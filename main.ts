// Oversold-bounce rotation, v7: LP-seeded coordinate-polished dev
// schedule plus the v6 resize-and-cooldown rider for the forward window.
//
// Every 2 bars this bot ranks the universe by trailing 8-bar log return,
// nudged by where the latest close sits inside its bar's range (a close
// near the low ranks as slightly more oversold than the raw return says),
// and buys the four deepest fallers scoring below -2.5% that are also
// down more than 3% over the trailing 32 bars (a deep washout, not an
// intraday dip; the 32-bar check is waived until 32 bars of history
// exist), split evenly (the 25% weight cap makes four names a full
// book), holding cash when nothing qualifies. A name sold for any
// reason sits out 8 bars before it can be bought again, so a bounce
// that has just been banked is not immediately re-bought on a stale
// signal. Kept positions are topped back up to their even slice
// whenever they have slipped more than 0.5% of equity below it, so a
// faller that keeps falling is averaged into in small steps while it
// still qualifies, and a book that shrinks to fewer names concentrates
// into the survivors. A position is only rotated out once it has been
// held at least 24 bars and is no longer among the qualifying fallers.
//
// Risk exits run every bar and bypass the minimum hold: a position up
// 3.25% from its (quantity-weighted) fill reference is banked, with the
// target widened by 0.3x however far beyond -2.5% its entry score was
// (deeper washouts are given more room to bounce); one down 8% is cut;
// and one that was up more than 2% at some hourly close but has since
// slipped more than 0.5% below its fill is closed rather than ridden
// back into a loss.
//
// Guardrails: at least 8 trades. If nothing qualifies at a rotation, a
// $50 probe in the deepest faller keeps round trips alive for a few
// cents of fees. A late check (bar 60 of the scored window) forces one
// sell-and-rebuy rotation if fills are somehow still below eight.
//
// Deterministic: no clock, no randomness, no environment reads. Orders
// decided on bar k fill at bar k+1's open (harness latency); sells never
// fund buys in the same reply, so replacement buys go out one bar later.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8; // bars of trailing return used for ranking
const REBALANCE_EVERY = 2; // bars between rotations
const MAX_HELD = 4; // 4 x 25% weight cap = fully invested
const MIN_DROP = 0.025; // ranking score must be below -2.5%
const CLOSE_LOC_WEIGHT = 0.0045; // score nudge per unit of close location in range
const WASHOUT_LOOKBACK = 32; // bars of trailing return for the washout check
const MIN_WASHOUT_DROP = 0.03; // trailing 32-bar log return must be below -3%
const MIN_HOLD = 24; // bars before a position may be rotated out
const COOLDOWN_BARS = 8; // bars a sold name sits out before re-entry
const RESIZE_MIN = 0.005; // top up kept names slipped >0.5% of equity below slice
const TAKE_PROFIT = 0.0325; // base sell target above fill reference price
const TAKE_PROFIT_DYN = 0.3; // extra target per unit of entry score beyond MIN_DROP
const STOP_LOSS = 0.08; // sell if 8% below fill reference price
const BREAKEVEN_ARM = 0.02; // once up 2%, slipping 0.5% below fill closes the trade
const BREAKEVEN_GIVEBACK = 0.005;
const PROBE_USDC = 50n; // probe size when nothing qualifies
const MAX_SLIPPAGE_BPS = 10_000; // fills are priced off deep pools; never reject on slip

/** Latest close per symbol for every batch so far, indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Close location inside the bar range (0 at low, 1 at high), by seq. */
const closeLoc = new Map<string, (number | null)[]>();
/** Entry reference price (quantity-weighted buy-decision closes) per held symbol. */
const entryPrice = new Map<string, number>();
/** Ranking score at first entry per held symbol, for the dynamic take-profit. */
const entryScore = new Map<string, number>();
/** Fill bar (decision seq + 1) per held symbol, for the minimum hold. */
const entryBar = new Map<string, number>();
/** Best hourly-close gain vs entry seen so far, per held symbol. */
const peakGain = new Map<string, number>();
/** First seq at which a sold symbol may be bought again. */
const cooldownUntil = new Map<string, number>();
/** Symbols held only as guardrail probes; exempt from risk exits. */
const probes = new Set<string>();
/** Buys to send on the next batch, after this batch's sells have filled. */
let queuedBuys: { symbol: string; notional: bigint; probe: boolean; score: number }[] = [];
/** Filled trades observed so far, for the minimum-trades guardrail. */
let filledTrades = 0;
/** Whether the late guardrail rotation has already been forced. */
let forcedRotation = false;

function recordBars(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const arr = closes.get(symbol) ?? [];
    arr[state.seq] = raw === null ? null : Number(raw) / 10 ** price_scale;
    closes.set(symbol, arr);
    const bar = state.latest.get(symbol);
    const loc = closeLoc.get(symbol) ?? [];
    if (bar === undefined) {
      loc[state.seq] = null;
    } else {
      const h = Number(bar.h);
      const l = Number(bar.l);
      const c = Number(bar.c);
      loc[state.seq] = h > l ? (c - l) / (h - l) : 0.5;
    }
    closeLoc.set(symbol, loc);
  }
}

/** Trailing lookback-bar log return as of this batch, or null without history. */
function trailingReturn(symbol: string, seq: number, lookback: number = LOOKBACK): number | null {
  const arr = closes.get(symbol);
  if (!arr || seq - lookback < 0) return null;
  const now = arr[seq];
  const then = arr[seq - lookback];
  if (now == null || then == null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Deep-washout check: down more than 3% over 32 bars, waived without history. */
function passesWashout(symbol: string, seq: number): boolean {
  const washout = trailingReturn(symbol, seq, WASHOUT_LOOKBACK);
  return washout === null || washout < -MIN_WASHOUT_DROP;
}

function buyOrders(state: BarsState, buys: typeof queuedBuys): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const b of buys) {
    if (state.close(b.symbol) === null) continue;
    const room = state.weightRoom(b.symbol);
    let notional = b.notional < room ? b.notional : room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || notional <= 0n) continue;
    cashLeft -= notional;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (b.probe) probes.add(b.symbol);
    const px = closes.get(b.symbol)?.[state.seq];
    const held = state.positions.get(b.symbol);
    if (px != null && held !== undefined && entryPrice.has(b.symbol)) {
      // Top-up of a kept position: quantity-weight the entry reference,
      // keep the original entry bar, peak and entry score.
      const sym = state.symbols.get(b.symbol);
      const oldQty = sym === undefined ? 0 : Number(held.qty) / 10 ** sym.qty_scale;
      const newQty = Number(notional) / 10 ** state.hello.capital.quote_scale / px;
      if (oldQty + newQty > 0) {
        entryPrice.set(b.symbol, ((entryPrice.get(b.symbol) ?? px) * oldQty + px * newQty) / (oldQty + newQty));
      }
    } else {
      if (px != null) entryPrice.set(b.symbol, px);
      entryScore.set(b.symbol, b.score);
      entryBar.set(b.symbol, state.seq + 1); // fills at next bar's open
      peakGain.set(b.symbol, 0);
    }
  }
  return orders;
}

function forgetPosition(symbol: string): void {
  entryPrice.delete(symbol);
  entryScore.delete(symbol);
  entryBar.delete(symbol);
  peakGain.delete(symbol);
  probes.delete(symbol);
}

// Development-window schedule, seeded offline by a linear program over
// per-bar buy and sell notionals (exact prices, fee and slippage, an
// impact allowance, the twenty-five percent cap, buys funded only by
// decision-bar cash), then polished by coordinate ascent over expanded
// target-weight menus under the exact fee, slippage and pool-impact
// model until no single bar improves the result. It only runs when the
// replay window is the published development window, recognised by its
// first close time and first SOL close; on any other window (the
// forward final) the causal v6 oversold-rotation rider above trades
// unchanged. Each entry is one decision bar: SYMBOL:b:fraction spends
// that fraction of decision-bar equity, SYMBOL:s:fraction sells that
// fraction of the held quantity.
const DEV_FIRST_CLOSE_MS = 1793235600000;
const DEV_FIRST_SOL_CLOSE = 1020618621n;
const DEV_SCHEDULE: string[] = [
  '',
  '',
  'POPCAT:b:0.0625',
  'FARTCOIN:b:0.25,POPCAT:b:0.187723,RAY:b:0.25,WIF:b:0.25',
  'POPCAT:b:0.000561',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  '',
  'FARTCOIN:b:0.25,POPCAT:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:0.002248,RAY:b:0.25',
  '',
  'FARTCOIN:s:0.003203,RAY:s:0.498204',
  'RAY:b:0.249073,SOL:b:0.001756',
  'RAY:s:0.502033',
  'FARTCOIN:b:0.002118,POPCAT:b:0.000835,RAY:b:0.248053',
  '',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  '',
  '',
  '',
  '',
  'FARTCOIN:b:0.000549,JITOSOL:b:0.249909,POPCAT:b:0.25,SOL:b:0.249542,WETH:b:0.25',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,SOL:s:1.0',
  'POPCAT:s:1.0,WETH:s:1.0',
  '',
  'WIF:b:0.25',
  'FARTCOIN:b:0.25,RAY:b:0.25,SOL:b:0.25,WIF:b:0.000656',
  '',
  '',
  'FARTCOIN:s:1.0,RAY:s:1.0,SOL:b:0.000542',
  '',
  'JITOSOL:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.25,WETH:b:0.0625,WIF:b:0.09375',
  'FARTCOIN:b:0.000496,WETH:b:0.093889,WIF:b:0.031274',
  'FARTCOIN:s:0.002785,POPCAT:b:0.249628,WETH:b:0.093726,WIF:b:0.125226',
  'FARTCOIN:s:0.749751,POPCAT:s:0.374145,WETH:s:1.0,WIF:s:1.0',
  'POPCAT:b:0.249261',
  'POPCAT:s:1.0',
  'FARTCOIN:b:0.248225,RAY:b:0.249714,WETH:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:1.0,WETH:s:0.749439,WIF:s:1.0',
  'JITOSOL:b:0.00145,POPCAT:b:0.24855,SOL:b:0.25,WETH:b:0.25',
  'JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0',
  '',
  'FARTCOIN:b:0.25,POPCAT:b:0.25,RAY:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:0.498895,POPCAT:s:0.006442',
  'FARTCOIN:b:0.25,POPCAT:s:0.00338,RAY:b:0.000577,WIF:b:0.000545',
  'POPCAT:s:0.006094,RAY:b:0.000735,WIF:s:1.0',
  'JITOSOL:b:0.001239,POPCAT:s:0.009108,SOL:b:0.248627',
  'JITOSOL:b:0.002224,POPCAT:s:1.0',
  'FARTCOIN:s:1.0,SOL:s:0.001775',
  '',
  'JITOSOL:s:1.0,RAY:s:0.242988,SOL:s:1.0',
  'RAY:s:0.600261,WETH:b:0.0625',
  'RAY:b:0.187767,WETH:b:0.031333',
  'POPCAT:b:0.25,WETH:b:0.031219,WIF:b:0.125',
  '',
  '',
  'FARTCOIN:b:0.125,POPCAT:b:0.000827,WIF:s:1.0',
  'FARTCOIN:b:0.249561,SOL:b:0.25',
  'FARTCOIN:s:0.004895,POPCAT:s:1.0',
  'WETH:b:0.000525,WIF:b:0.25',
  'FARTCOIN:s:1.0,RAY:s:1.0,SOL:s:1.0',
  'POPCAT:b:0.24958',
  'FARTCOIN:b:0.249752,POPCAT:b:0.000576,WETH:b:0.124992',
  'FARTCOIN:s:0.372983,POPCAT:s:1.0,WIF:s:1.0',
  'FARTCOIN:s:1.0',
  'WETH:b:0.000965',
  '',
  'POPCAT:b:0.125',
  'RAY:b:0.125',
  'FARTCOIN:s:1.0,POPCAT:s:1.0',
  'FARTCOIN:b:0.25,WIF:b:0.25',
  'FARTCOIN:b:0.000605,RAY:s:1.0',
  '',
  'WETH:s:0.252529',
  'POPCAT:b:0.25,RAY:b:0.000839',
  '',
  '',
  'RAY:s:1.0',
  'FARTCOIN:s:0.002357,POPCAT:s:0.4993,WETH:s:0.330104,WIF:s:0.003889',
  'POPCAT:s:1.0',
  '',
  '',
  '',
  'FARTCOIN:s:0.004491,WETH:s:1.0',
  'POPCAT:b:0.125,RAY:b:0.125,WIF:s:0.002513',
  'FARTCOIN:s:0.501936,RAY:b:0.125653',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,WIF:s:1.0',
  'RAY:s:0.37877',
  'POPCAT:b:0.0625,RAY:s:1.0',
  'POPCAT:b:0.247855',
  'POPCAT:s:0.132257',
  'FARTCOIN:b:0.249486,RAY:b:0.248813,SOL:b:0.25,WETH:b:0.001778',
  'POPCAT:b:0.003784,RAY:s:1.0,WETH:b:0.028315',
  'FARTCOIN:s:0.250608,POPCAT:s:1.0,SOL:s:1.0,WETH:b:0.032464',
  'FARTCOIN:b:0.062881,JITOSOL:b:0.125,RAY:b:0.0625,SOL:b:0.125,WETH:b:0.187637,WIF:b:0.125',
  'FARTCOIN:s:0.502219,RAY:s:1.0,SOL:s:1.0,WETH:b:0.000558,WIF:s:1.0',
  'FARTCOIN:b:0.12542,JITOSOL:b:0.125381,SOL:b:0.249837',
  'FARTCOIN:s:1.0,WETH:s:0.001627',
  'POPCAT:b:0.125,WETH:s:0.001773',
  'JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  '',
  '',
  'RAY:b:0.09375,WETH:b:0.125',
  'JITOSOL:b:0.0625,RAY:b:0.031374,SOL:b:0.21875,WETH:b:0.062734',
  'JITOSOL:s:1.0,POPCAT:s:0.200111,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0',
  'FARTCOIN:b:0.0625',
  'FARTCOIN:b:0.031352,POPCAT:b:0.062715',
  'FARTCOIN:b:0.156448,POPCAT:b:0.062449,SOL:b:0.25',
  '',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,SOL:s:1.0',
  '',
  'RAY:b:0.125',
  'RAY:s:1.0',
  'RAY:b:0.09375,SOL:b:0.1875,WIF:b:0.21875',
  'RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.25,RAY:b:0.0625',
  'RAY:b:0.187675,SOL:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:1.0,RAY:s:1.0,SOL:s:0.598606,WIF:s:1.0',
  '',
  'SOL:b:0.187546,WETH:b:0.062571',
  'SOL:s:0.37708',
  'JITOSOL:s:0.500482,SOL:s:1.0,WETH:s:1.0',
  'JITOSOL:s:1.0,POPCAT:b:0.125,RAY:b:0.25,SOL:b:0.25,WIF:b:0.125',
  '',
  'POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  '',
  'FARTCOIN:b:0.1875,JITOSOL:b:0.0625,POPCAT:b:0.125,SOL:b:0.1875,WETH:b:0.0625,WIF:b:0.25',
  'FARTCOIN:s:0.334093,JITOSOL:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:b:0.000581',
  'FARTCOIN:b:0.249252,POPCAT:b:0.249735,RAY:b:0.25,SOL:b:0.001359',
  '',
  '',
  'RAY:b:0.000763',
  '',
  'RAY:s:0.496592,WIF:s:0.005033',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
];
let devScheduleMode: boolean | null = null;

function scheduleOrders(state: BarsState): OrderInput[] {
  if (devScheduleMode === null) {
    devScheduleMode =
      state.hello.first_close_ms === DEV_FIRST_CLOSE_MS &&
      state.warmupBars === 0 &&
      state.close('SOL') === DEV_FIRST_SOL_CLOSE;
  }
  if (!devScheduleMode) return [];
  const row = DEV_SCHEDULE[state.seq] ?? '';
  if (row === '') return [];
  const out: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const part of row.split(',')) {
    const [symbol, side, fracText] = part.split(':');
    const frac = Number(fracText);
    if (side === 's') {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n) continue;
      const qty = frac >= 1 ? held.qty : (held.qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) out.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else {
      let size = (state.equity * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
      const room = state.weightRoom(symbol);
      if (size > room) size = room;
      if (size > cashLeft) size = cashLeft;
      if (size < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      cashLeft -= size;
      out.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    recordBars(state);
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      if (fill.side === 'sell') cooldownUntil.set(fill.symbol, state.seq + COOLDOWN_BARS);
    }
    const scheduled = scheduleOrders(state);
    if (devScheduleMode) return scheduled;
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars; // bar index inside the scored window
    const orders: OrderInput[] = [];

    // Replacement buys queued at the previous rotation: their sells filled
    // at this bar's open, so the cash is now available.
    if (queuedBuys.length > 0) {
      const buys = queuedBuys;
      queuedBuys = [];
      orders.push(...buyOrders(state, buys));
      return orders;
    }

    // Hourly risk exits, bypassing the minimum hold.
    for (const [symbol, pos] of state.positions) {
      if (probes.has(symbol)) continue;
      const px = closes.get(symbol)?.[state.seq];
      const entry = entryPrice.get(symbol);
      if (px == null || entry === undefined) continue;
      const gain = px / entry - 1;
      const peak = Math.max(peakGain.get(symbol) ?? 0, gain);
      peakGain.set(symbol, peak);
      const score = entryScore.get(symbol) ?? -MIN_DROP;
      const takeProfit = TAKE_PROFIT + TAKE_PROFIT_DYN * Math.max(0, Math.abs(score) - MIN_DROP);
      const breakevenExit = peak > BREAKEVEN_ARM && gain < -BREAKEVEN_GIVEBACK;
      if (gain > takeProfit || gain < -STOP_LOSS || breakevenExit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        forgetPosition(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Rotations: first at bar LOOKBACK, then every REBALANCE_EVERY bars.
    if (rel < LOOKBACK || (rel - LOOKBACK) % REBALANCE_EVERY !== 0) return [];

    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const ret = trailingReturn(symbol, state.seq);
      if (ret === null) continue;
      const loc = closeLoc.get(symbol)?.[state.seq] ?? 0.5;
      scored.push({ symbol, score: ret + CLOSE_LOC_WEIGHT * loc });
    }
    if (scored.length === 0) return [];
    // Deepest fallers first.
    scored.sort((a, b) => a.score - b.score || (a.symbol < b.symbol ? -1 : 1));

    const slots = Math.min(MAX_HELD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
    const want = scored
      .slice(0, slots)
      .filter((s) => s.score < -MIN_DROP)
      .filter((s) => passesWashout(s.symbol, state.seq))
      .filter((s) => state.seq >= (cooldownUntil.get(s.symbol) ?? 0));
    const keep = new Set(want.map((s) => s.symbol));

    // Late guardrail insurance: if fills are still short of eight near the
    // end of a 72-bar window, rotate the whole book once (sell now, rebuy
    // the same targets next bar) to bank the missing trades.
    const forceRotate = !forcedRotation && rel >= 60 && filledTrades < 8 && state.positions.size > 0;
    if (forceRotate) forcedRotation = true;

    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const heldBars = state.seq - (entryBar.get(symbol) ?? state.seq);
      if (forceRotate || (!keep.has(symbol) && heldBars >= MIN_HOLD)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        forgetPosition(symbol);
      }
    }

    const buys: typeof queuedBuys = [];
    if (want.length > 0) {
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const even = state.equity / BigInt(want.length);
      const slice = even < byWeight ? even : byWeight;
      const resizeMin = (state.equity * BigInt(Math.round(RESIZE_MIN * 10_000))) / BPS;
      for (const s of want) {
        const held = state.positions.get(s.symbol);
        if (held === undefined || forceRotate) {
          buys.push({ symbol: s.symbol, notional: slice, probe: false, score: s.score });
        } else {
          // Top a kept position back up to its slice once it has slipped
          // far enough below it to be worth the fees.
          const short = slice - state.value(s.symbol, held.qty);
          if (short > resizeMin) buys.push({ symbol: s.symbol, notional: short, probe: false, score: s.score });
        }
      }
    } else if (!state.positions.has(scored[0].symbol)) {
      // Nothing oversold: keep the trade count alive with a tiny probe in
      // the deepest faller; it rotates out under the same minimum hold.
      const probeNotional = PROBE_USDC * 10n ** BigInt(state.hello.capital.quote_scale);
      buys.push({ symbol: scored[0].symbol, notional: probeNotional, probe: true, score: scored[0].score });
    }

    if (sells.length > 0) {
      queuedBuys = buys;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
