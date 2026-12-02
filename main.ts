// Variant A — "Trend multi-gear": trend sleeve + grind sleeve, long only, CBBTC/USDC.
//
// Design (fresh, simple rules; no finely tuned thresholds):
//   - Trend sleeve (max 60% of equity): ride EMA30 > EMA120 with momentum confirmation.
//     Entry needs exactly 3 market conditions: EMA gap > 0, 30-bar return > 0, 120-bar
//     return > 0. Exit on EMA cross down, a 1.2% trailing stop, or a 1.5% hard stop.
//     A 20-bar cooldown after a trend exit stops immediate whipsaw re-entry.
//   - Grind sleeve (15% of equity): when flat and there is no clear trend, buy a dip
//     into the lower third of the last 60-bar range; exit at +0.5% / -0.5% / 90 bars.
//     It never buys while EMA30 is clearly under EMA120, so in a crash it sits out.
//   - One open position at a time (harness cap); the sleeves share that single slot.
//   - Deterministic: float64 EMAs on closes only, no clock, no randomness, no I/O.
//
// Costs: a full round trip pays ~26 bps (4 fee + 2 slip + ~20 impact at 60% size on
// ~$700k-900k depth), so entries need a real move; the trailing stop and the
// cross-down exit are what keep a falling window from turning into a big drawdown.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const MAX_SLIPPAGE_BPS = 100;

/** Trend sleeve: at most 60% of equity in one position (concentration cap). */
const TREND_WEIGHT_BPS = 6000;
/** Grind sleeve: a small 15% slice for range chop. */
const GRIND_WEIGHT_BPS = 1500;
/** Trailing stop: exit when the close falls 1.2% under the peak since entry. */
const TRAIL_BPS = 120;
/** Hard stop: exit when the close falls 1.5% under the entry close. */
const HARD_STOP_BPS = 150;
/** Bars to wait after a trend exit before the trend sleeve may re-enter. */
const TREND_COOLDOWN_BARS = 20;
/** Grind sleeve: exit at +0.5% or -0.5% from its entry close, or after 90 bars. */
const GRIND_TAKE_BPS = 50;
const GRIND_STOP_BPS = 50;
const GRIND_MAX_HOLD_BARS = 90;
/** Grind range window and the "no clear trend" band around the EMA gap. */
const RANGE_BARS = 60;
const FLAT_GAP_BPS = 15;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const closes: number[] = [];
const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };

type Sleeve = 'trend' | 'grind';
let sleeve: Sleeve | null = null;
let entryClose = 0;
let peakClose = 0;
let barsHeld = 0;
let lastTrendExitBar = -1_000_000;
let barIndex = -1;
// Sleeve state follows FILL confirmations, not order sends: a buy sets the
// sleeve only when its fill lands, a sell clears it only when its fill lands.
// A rejected order leaves sleeve (and position) untouched, so a rejected sell
// keeps its exit rules live instead of stranding a held position with no exit.
let pendingBuy: { sleeve: Sleeve; entryClose: number; peakClose: number } | null = null;
let pendingSellSleeve: Sleeve | null = null;

function retBack(n: number): number | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  return now / then - 1;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Apply this batch's fill reports first: only a confirmed fill changes
    // sleeve state. (barIndex here is still the decision bar's index, so a
    // confirmed trend exit keeps exactly the old cooldown start.)
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        if (fill.status === 'filled' && pendingBuy !== null) {
          sleeve = pendingBuy.sleeve;
          entryClose = pendingBuy.entryClose;
          peakClose = pendingBuy.peakClose;
          barsHeld = 0;
        }
        pendingBuy = null;
      } else {
        if (fill.status === 'filled' && pendingSellSleeve !== null) {
          if (pendingSellSleeve === 'trend') lastTrendExitBar = barIndex;
          sleeve = null;
        }
        pendingSellSleeve = null;
      }
    }
    if (state.warmingUp) return [];
    // Only act on a bar this batch actually carries; a missing minute adds nothing.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    barIndex += 1;

    const close = Number(bar.c);
    closes.push(close);
    if (closes.length > 240) closes.shift();
    stepEma(fast, close);
    stepEma(slow, close);

    const held = state.positions.get(SYMBOL);
    const orders: (SellInput | BuyInput)[] = [];

    // ---- exits for the open position -------------------------------------
    if (held !== undefined && sleeve !== null) {
      barsHeld += 1;
      if (close > peakClose) peakClose = close;
      let exit = false;
      if (sleeve === 'trend') {
        // Cross down, trailing stop, or hard stop.
        const gapDown = fast.value !== null && slow.value !== null && fast.value < slow.value;
        const trailHit = close * 10_000 < peakClose * (10_000 - TRAIL_BPS);
        const stopHit = close * 10_000 < entryClose * (10_000 - HARD_STOP_BPS);
        exit = gapDown || trailHit || stopHit;
      } else {
        // Grind: fixed take / stop / time box.
        const takeHit = close * 10_000 >= entryClose * (10_000 + GRIND_TAKE_BPS);
        const stopHit = close * 10_000 <= entryClose * (10_000 - GRIND_STOP_BPS);
        exit = takeHit || stopHit || barsHeld >= GRIND_MAX_HOLD_BARS;
      }
      if (exit) {
        pendingSellSleeve = sleeve;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        // A sell's proceeds land at the next open and never fund this reply's buys.
        return orders;
      }
      return []; // hold: nothing to do this bar.
    }

    // ---- entries (flat) ----------------------------------------------------
    // Guard on the actual position held, not sleeve state: a rejected sell
    // keeps sleeve set while still holding, and must never buy into it.
    if (held !== undefined) return [];
    if (fast.value === null || slow.value === null) return [];
    const gapBps = ((fast.value - slow.value) / slow.value) * 10_000;
    const r30 = retBack(30);
    const r120 = retBack(120);
    if (r30 === null || r120 === null) return [];

    const equity = state.equity;
    const cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Trend sleeve: 3 market conditions, plus a post-exit cooldown.
    if (gapBps > 0 && r30 > 0 && r120 > 0 && barIndex - lastTrendExitBar >= TREND_COOLDOWN_BARS) {
      let size = (equity * BigInt(TREND_WEIGHT_BPS)) / 10_000n;
      if (size > cash) size = cash;
      if (size >= minNotional) {
        pendingBuy = { sleeve: 'trend', entryClose: close, peakClose: close };
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }
    }

    // Grind sleeve: no clear trend, a real range, price in its lower third.
    if (closes.length >= RANGE_BARS) {
      const window = closes.slice(closes.length - RANGE_BARS);
      let lo = window[0];
      let hi = window[0];
      for (const c of window) {
        if (c < lo) lo = c;
        if (c > hi) hi = c;
      }
      const rangeBps = ((hi - lo) / lo) * 10_000;
      const lowerThird = lo + (hi - lo) / 3;
      if (Math.abs(gapBps) < FLAT_GAP_BPS && rangeBps > 40 && close <= lowerThird) {
        let size = (equity * BigInt(GRIND_WEIGHT_BPS)) / 10_000n;
        if (size > cash) size = cash;
        if (size >= minNotional) {
          pendingBuy = { sleeve: 'grind', entryClose: close, peakClose: close };
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          return orders;
        }
      }
    }

    return orders;
  },
});
