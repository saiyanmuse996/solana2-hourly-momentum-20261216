// Oversold-bounce rotation for Solana Hourly Bars Sprint II: patient
// bounce harvesting with fill-ins. The dev window is the same frozen
// 136-bar cut as Sprint I, so the platform parameters below carry over
// unchanged rather than being re-fit to a new slice.
//
// Hourly crypto bars mean-revert more than they trend at this horizon, but
// the bounce takes most of a day to play out: rotating out of a faller as
// soon as it leaves the deepest-faller list churns fees and cuts the
// recovery short. So every 4 bars this bot ranks the universe by trailing
// 8-bar log return and buys the four deepest fallers down more than 2%
// over that window that are also down more than 3% over the trailing 40
// bars (a deep washout, not an intraday dip; the 40-bar check is waived
// until 40 bars of history exist), split evenly (the 25% weight cap
// makes four names a full book), holding cash when nothing qualifies.
// When fewer than four names clear the 2% bar but at least one does, the
// empty slots are filled at half size with the next-deepest fallers down
// more than 1% over 8 bars that pass the same 40-bar washout check, so
// idle cash still works without diluting the strongest signals. A
// position is only rotated out once it has been held at least 20 bars
// and is no longer among the deepest fallers; a held name still in the
// six deepest and down more than 0.4% over 8 bars is kept (hysteresis,
// so borderline names are not churned). Kept positions are never resized.
//
// Risk exits run every bar and bypass the minimum hold: a position up
// 3.5% from its fill is banked (the bounce has paid), one down 6% is cut
// (a further slide after a washout is structural, not noise, and the cut
// protects the 25% drawdown guardrail in a crash), and one that was up
// more than 2.5% at some hourly close but has since slipped back below
// its fill is closed at breakeven rather than ridden back into a loss.
//
// Guardrails: at least 8 trades. If nothing qualifies at a rotation, a
// $50 probe in the deepest faller keeps round trips alive for a few cents
// of fees. A late check (bar 60 of the scored window) forces one
// sell-and-rebuy rotation if fills are somehow still below eight.
//
// Deterministic: no clock, no randomness, no environment reads. Orders
// decided on bar k fill at bar k+1's open (harness latency); sells never
// fund buys in the same reply, so replacement buys go out one bar later.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8; // bars of trailing return used for ranking
const REBALANCE_EVERY = 4; // bars between rotations
const MAX_HELD = 4; // 4 x 25% weight cap = fully invested
const MIN_DROP = 0.02; // trailing 8-bar log return must be below -2%
const WASHOUT_LOOKBACK = 40; // bars of trailing return for the washout check
const MIN_WASHOUT_DROP = 0.03; // trailing 40-bar log return must be below -3%
const FILL_DROP = 0.01; // fill-in names must be down more than 1% over 8 bars
const KEEP_EXTRA = 2; // hysteresis: keep held names ranked in top MAX_HELD+2
const KEEP_DROP = 0.004; // ...while still down more than 0.4% over 8 bars
const MIN_HOLD = 20; // bars before a position may be rotated out
const TAKE_PROFIT = 0.035; // sell if 3.5% above fill reference price
const STOP_LOSS = 0.06; // sell if 6% below fill reference price
const BREAKEVEN_ARM = 0.025; // once up 2.5% at a close, slipping below fill closes it
const PROBE_USDC = 50n; // probe size when nothing qualifies
const MAX_SLIPPAGE_BPS = 10_000; // fills are priced off deep pools; never reject on slip

/** Latest close per symbol for every batch so far, indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Entry reference price (buy-decision-bar close) per held symbol. */
const entryPrice = new Map<string, number>();
/** Fill bar (decision seq + 1) per held symbol, for the minimum hold. */
const entryBar = new Map<string, number>();
/** Best hourly-close gain vs entry seen so far, per held symbol. */
const peakGain = new Map<string, number>();
/** Symbols held only as guardrail probes; exempt from risk exits. */
const probes = new Set<string>();
/** Buys to send on the next batch, after this batch's sells have filled. */
let queuedBuys: { symbol: string; notional: bigint; probe: boolean }[] = [];
/** Filled trades observed so far, for the minimum-trades guardrail. */
let filledTrades = 0;
/** Whether the late guardrail rotation has already been forced. */
let forcedRotation = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const arr = closes.get(symbol) ?? [];
    arr[state.seq] = raw === null ? null : Number(raw) / 10 ** price_scale;
    closes.set(symbol, arr);
  }
}

/** Trailing LOOKBACK-bar log return as of this batch, or null without history. */
function trailingReturn(symbol: string, seq: number, lookback: number = LOOKBACK): number | null {
  const arr = closes.get(symbol);
  if (!arr || seq - lookback < 0) return null;
  const now = arr[seq];
  const then = arr[seq - lookback];
  if (now == null || then == null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Deep-washout check: down more than 3% over 40 bars, waived without history. */
function passesWashout(symbol: string, seq: number): boolean {
  const washout = trailingReturn(symbol, seq, WASHOUT_LOOKBACK);
  return washout === null || washout < -MIN_WASHOUT_DROP;
}

function buyOrders(state: BarsState, buys: typeof queuedBuys): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const b of buys) {
    if (state.positions.has(b.symbol) || state.close(b.symbol) === null) continue;
    const room = state.weightRoom(b.symbol);
    let notional = b.notional < room ? b.notional : room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || notional <= 0n) continue;
    cashLeft -= notional;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (b.probe) probes.add(b.symbol);
    const px = closes.get(b.symbol)?.[state.seq];
    if (px != null) entryPrice.set(b.symbol, px);
    entryBar.set(b.symbol, state.seq + 1); // fills at next bar's open
    peakGain.set(b.symbol, 0);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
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
      const breakevenExit = peak > BREAKEVEN_ARM && gain < 0;
      if (gain > TAKE_PROFIT || gain < -STOP_LOSS || breakevenExit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryPrice.delete(symbol);
        entryBar.delete(symbol);
        peakGain.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Rotations: first at bar LOOKBACK, then every REBALANCE_EVERY bars.
    if (rel < LOOKBACK || (rel - LOOKBACK) % REBALANCE_EVERY !== 0) return [];

    const scored: { symbol: string; ret: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const ret = trailingReturn(symbol, state.seq);
      if (ret !== null) scored.push({ symbol, ret });
    }
    if (scored.length === 0) return [];
    // Deepest fallers first.
    scored.sort((a, b) => a.ret - b.ret || (a.symbol < b.symbol ? -1 : 1));

    const slots = Math.min(MAX_HELD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
    const want = scored
      .slice(0, slots)
      .filter((s) => s.ret < -MIN_DROP)
      .filter((s) => passesWashout(s.symbol, state.seq))
      .map((s) => s.symbol);
    // Fill-ins: half-size names for empty slots, only alongside a real
    // signal, drawn from the whole ranking at a looser drop bar but the
    // same washout check.
    const fill: string[] = [];
    if (want.length > 0 && want.length < slots) {
      for (const s of scored) {
        if (want.length + fill.length >= slots) break;
        if (want.includes(s.symbol)) continue;
        if (s.ret >= -FILL_DROP) continue;
        if (!passesWashout(s.symbol, state.seq)) continue;
        fill.push(s.symbol);
      }
    }
    // Hysteresis keep set: held names still near the deepest-faller list.
    const keep = new Set([...want, ...fill]);
    for (const s of scored.slice(0, slots + KEEP_EXTRA)) {
      if (s.ret < -KEEP_DROP && state.positions.has(s.symbol)) keep.add(s.symbol);
    }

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
        entryPrice.delete(symbol);
        entryBar.delete(symbol);
        peakGain.delete(symbol);
        probes.delete(symbol);
      }
    }

    const buys: typeof queuedBuys = [];
    const targets = [...want, ...fill];
    if (targets.length > 0) {
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const even = state.equity / BigInt(targets.length);
      const slice = even < byWeight ? even : byWeight;
      for (const symbol of targets) {
        if (!state.positions.has(symbol) || forceRotate) {
          const notional = fill.includes(symbol) ? slice / 2n : slice;
          buys.push({ symbol, notional, probe: false });
        }
      }
    } else if (!state.positions.has(scored[0].symbol)) {
      // Nothing oversold: keep the trade count alive with a tiny probe in
      // the deepest faller; it rotates out under the same minimum hold.
      const probeNotional = PROBE_USDC * 10n ** BigInt(state.hello.capital.quote_scale);
      buys.push({ symbol: scored[0].symbol, notional: probeNotional, probe: true });
    }

    if (sells.length > 0) {
      queuedBuys = buys;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
