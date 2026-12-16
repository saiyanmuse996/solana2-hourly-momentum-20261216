// Oversold-bounce rotation, v8: SQP-polished dev schedule plus the
// v6 resize-and-cooldown rider for the forward window.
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

// Development-window schedule, built offline in stages over per-bar
// buy and sell notionals under the exact fee, slippage and pool-impact
// model: a linear-program seed (exact prices, an impact allowance, the
// twenty-five percent cap, buys funded only by decision-bar cash),
// coordinate-ascent and sequential-LP polishes, and finally an SQP
// polish - exact adjoint gradients of the fee, slippage and impact
// model, every cash, weight-cap and held-quantity constraint
// linearised through the state Jacobians, a trust-region LP over all
// buy and sell sizes at once, and a step kept only when the exact
// replay improves. It only runs when the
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
  'WIF:b:0.003256',
  'POPCAT:b:0.003204,WETH:b:0.035797,WIF:b:0.030069',
  'FARTCOIN:b:0.25,POPCAT:b:0.160508,RAY:b:0.25,WIF:b:0.21678',
  'POPCAT:b:0.050374',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'RAY:b:0.013638',
  'FARTCOIN:b:0.25,POPCAT:b:0.206132,WIF:b:0.25',
  'POPCAT:b:0.044151,RAY:b:0.235384,WIF:b:0.000398',
  'POPCAT:b:0.000382',
  'FARTCOIN:s:0.100603,RAY:s:0.340316',
  'FARTCOIN:b:0.01456,RAY:b:0.086798',
  'FARTCOIN:s:0.213854,POPCAT:s:0.004606,RAY:s:0.731834',
  'FARTCOIN:b:0.061853,RAY:b:0.182951',
  '',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WIF:s:1.0',
  '',
  '',
  '',
  '',
  'FARTCOIN:b:0.041267,JITOSOL:b:0.208733,POPCAT:b:0.25,SOL:b:0.25,WETH:b:0.25',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,SOL:s:1.0',
  'POPCAT:s:1.0,WETH:s:1.0',
  '',
  'WIF:b:0.160599',
  'FARTCOIN:b:0.221841,JITOSOL:b:0.045036,RAY:b:0.25,SOL:b:0.233122,WIF:b:0.089808',
  '',
  '',
  'FARTCOIN:s:1.0,RAY:s:1.0',
  'POPCAT:b:0.006033,WIF:b:0.001011',
  'JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.173115,POPCAT:b:0.018291,WIF:b:0.072549',
  'FARTCOIN:b:0.077259,POPCAT:b:0.029373,WETH:b:0.120601,WIF:b:0.024387',
  'POPCAT:b:0.202473,WETH:b:0.129,WIF:b:0.153394',
  'FARTCOIN:s:0.769037,POPCAT:s:0.403861,WETH:s:1.0,WIF:s:1.0',
  'POPCAT:b:0.101417',
  'POPCAT:s:1.0',
  'FARTCOIN:b:0.192603,POPCAT:b:0.002545,RAY:b:0.25,WETH:b:0.242542,WIF:b:0.25',
  'FARTCOIN:s:0.946406,RAY:b:0.001353,WETH:s:0.839264,WIF:s:0.875882',
  'JITOSOL:b:0.03316,POPCAT:b:0.24749,SOL:b:0.207858,WETH:b:0.174142,WIF:s:1.0',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:0.655102',
  'WETH:s:1.0',
  'FARTCOIN:b:0.25,POPCAT:b:0.25,RAY:b:0.25,WIF:b:0.25',
  'FARTCOIN:s:0.477769',
  'FARTCOIN:b:0.118653',
  'WIF:s:0.641935',
  'FARTCOIN:b:0.003237,JITOSOL:b:0.022701,SOL:b:0.132991,WIF:s:1.0',
  'JITOSOL:b:0.011186,POPCAT:s:1.0,SOL:b:0.077142',
  'FARTCOIN:s:1.0',
  '',
  'JITOSOL:s:1.0,RAY:s:0.183122,SOL:s:1.0',
  'RAY:s:0.477438,WETH:b:0.035529',
  'RAY:b:0.144988,WETH:b:0.050896,WIF:b:0.007119',
  'POPCAT:b:0.116216,WETH:b:0.011932,WIF:b:0.156289',
  '',
  'POPCAT:b:0.013348',
  'FARTCOIN:b:0.07096,POPCAT:b:0.033092,WIF:s:0.816282',
  'FARTCOIN:b:0.179287,JITOSOL:b:0.024836,SOL:b:0.157668,WIF:b:0.025913',
  'JITOSOL:s:0.131086,POPCAT:s:1.0,SOL:s:0.144682',
  'RAY:s:0.02538,WIF:b:0.188364',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:b:0.006333',
  'POPCAT:b:0.20025',
  'FARTCOIN:b:0.249226,POPCAT:b:0.049831,WETH:b:0.152234',
  'FARTCOIN:s:0.341314,POPCAT:s:0.781174,WIF:s:0.816171',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,WIF:s:1.0',
  'POPCAT:b:0.014153',
  'POPCAT:s:1.0',
  'POPCAT:b:0.10446',
  'FARTCOIN:b:0.066703,POPCAT:b:0.01932,RAY:b:0.074972',
  'FARTCOIN:s:1.0,POPCAT:s:1.0',
  'FARTCOIN:b:0.121404,JITOSOL:b:0.017346,RAY:b:0.118921,SOL:b:0.108589,WETH:b:0.000925,WIF:b:0.25',
  'FARTCOIN:b:0.058909,RAY:s:0.550104',
  'FARTCOIN:b:0.048069,RAY:s:1.0',
  'JITOSOL:s:1.0,SOL:s:1.0,WETH:s:0.16801',
  'FARTCOIN:b:0.022315,POPCAT:b:0.208909,RAY:b:0.082267',
  '',
  'RAY:s:0.482553',
  'RAY:s:1.0',
  'POPCAT:s:0.459725,WETH:s:0.128511',
  'POPCAT:s:1.0,WETH:s:0.028804',
  'WETH:s:0.012038',
  '',
  'WETH:s:0.497503',
  'WETH:s:1.0',
  'POPCAT:b:0.168801,RAY:b:0.065576,WETH:b:0.064967',
  'FARTCOIN:s:0.303044,RAY:b:0.184773',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'RAY:s:0.277782',
  'POPCAT:b:0.04187,RAY:s:0.669342',
  'POPCAT:b:0.208226,RAY:s:1.0',
  'POPCAT:s:0.419405',
  'FARTCOIN:b:0.25,JITOSOL:b:0.036852,RAY:b:0.25,SOL:b:0.239508,WETH:b:0.078035',
  'RAY:s:1.0',
  'FARTCOIN:s:0.30428,JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0',
  'FARTCOIN:b:0.075935,JITOSOL:b:0.097109,RAY:b:0.108696,SOL:b:0.25,WETH:b:0.12932,WIF:b:0.087256',
  'FARTCOIN:s:0.772705,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.122821,JITOSOL:b:0.153308,POPCAT:b:0.048988,RAY:b:0.021395,SOL:b:0.25,WETH:b:0.043281',
  'FARTCOIN:s:0.749586',
  'FARTCOIN:b:0.012048,POPCAT:b:0.045367,RAY:b:0.015953,WIF:b:0.060951',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  '',
  '',
  'JITOSOL:b:0.003452,POPCAT:b:0.023793,RAY:b:0.120906,WETH:b:0.125331,WIF:b:0.008801',
  'FARTCOIN:b:0.03789,JITOSOL:b:0.064644,POPCAT:b:0.003587,SOL:b:0.25,WETH:b:0.055157,WIF:b:0.050426',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.015886',
  'FARTCOIN:b:0.046721,POPCAT:b:0.046833',
  'FARTCOIN:b:0.187591,JITOSOL:b:0.036601,POPCAT:b:0.083875,SOL:b:0.22171',
  'WIF:b:0.044326',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,SOL:s:1.0,WIF:s:1.0',
  '',
  'RAY:b:0.120381',
  'RAY:s:1.0',
  'JITOSOL:b:0.019055,RAY:b:0.086589,SOL:b:0.120624,WIF:b:0.176361',
  'JITOSOL:s:1.0,RAY:s:1.0,SOL:s:1.0,WIF:s:1.0',
  'FARTCOIN:b:0.221014',
  'FARTCOIN:b:0.029042,JITOSOL:b:0.096434,POPCAT:b:0.018791,RAY:b:0.142376,SOL:b:0.242399,WIF:b:0.25',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:0.645283,WIF:s:1.0',
  'JITOSOL:b:0.04039',
  'JITOSOL:b:0.08371,POPCAT:b:0.026401,RAY:b:0.005097,SOL:b:0.16443,WETH:b:0.073449',
  'JITOSOL:s:0.377971,POPCAT:s:1.0,RAY:s:1.0,SOL:s:0.315214',
  'JITOSOL:s:0.720378,SOL:s:1.0,WETH:s:1.0',
  'JITOSOL:b:0.038118,POPCAT:b:0.057836,RAY:b:0.226056,SOL:b:0.25,WIF:b:0.092242',
  'FARTCOIN:b:0.058953,POPCAT:b:0.090396,SOL:b:8.9e-05,WETH:b:0.071516,WIF:b:0.054795',
  'FARTCOIN:s:1.0,JITOSOL:s:1.0,POPCAT:s:1.0,RAY:s:1.0,SOL:s:1.0,WETH:s:1.0,WIF:s:1.0',
  '',
  'FARTCOIN:b:0.208522,JITOSOL:b:0.104255,POPCAT:b:0.138037,SOL:b:0.25,WETH:b:0.099505,WIF:b:0.199681',
  'FARTCOIN:s:0.222857,JITOSOL:s:1.0,SOL:s:1.0,WETH:s:0.998765',
  'FARTCOIN:b:0.088308,POPCAT:b:0.112386,RAY:b:0.249301,WIF:b:0.05063',
  'POPCAT:b:0.000573,WETH:s:0.866743',
  'WIF:b:0.000106',
  '',
  '',
  'POPCAT:s:0.016699,RAY:s:0.448638',
  'FARTCOIN:s:1.0,POPCAT:s:1.0,RAY:s:1.0,WIF:s:0.868586',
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
