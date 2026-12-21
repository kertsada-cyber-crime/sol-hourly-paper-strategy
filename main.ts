// Washout + Breakout — dual-sleeve hourly rotation for solana-bars-1h.
//
// Idea (from the synthesis in the repo's README and the dev leaderboard): in a
// falling market the edge is buying washed-out dips and selling the bounce;
// in a rally the edge is holding the strongest names. This bot runs both
// sleeves under one roof, with a breadth gate choosing between them:
//
//   Dip sleeve (mean reversion, the core): buy an asset whose close fell at
//     least 5% over the last 24 bars (or 4.5% over 8 bars while still 2% down
//     over 24), up to 4 positions at 25% of equity each. Exit: bank half at
//     +4% take profit and let the rest ride to +8% (trailing stop -3%),
//     stop loss -5.5%, time stop 10 bars (14 for runners). The thesis is
//     snap-back after a washout; the stop only caps the tail. Entries fire on
//     the dip bar itself — a "wait for a green reclaim bar" filter was tested
//     and rejected: hourly bounces are fast and the fill lag already costs a
//     bar, so waiting throws away the best of the move.
//   Momentum sleeve (rally insurance): when at least 5 of 7 assets are up
//     over 24 bars, buy the top names by 24-bar return (+5% or more, still
//     rising over 8 bars, close above its 12-bar average). Exit when the trend
//     breaks (24-bar return turns negative or the close falls under its
//     12-bar average) or on a -4% trailing stop from the peak.
//   Trend-dip (rally-regime dip): an asset trending up over 24 bars (+2% or
//     more) that just pulled back 2% over 8 bars is bought as a dip too, so
//     the bot is not stranded in cash when the final window rallies.
//   Breadth gate: breadth <= 1 (broad selloff) disables momentum entries;
//     breadth >= 5 prefers momentum over dip entries for free slots.
//
// Execution: sells are decided on one bar, buys on the next (a sell's
// proceeds never fund a buy in the same reply). Entry prices are taken from
// the harness fills, so take-profit / stop-loss / trailing stops are measured
// against real fill prices. All comparisons are exact BigInt cross-products,
// so ranking is deterministic; no clock, environment or randomness is read,
// and the same bars always produce the same replies.
//
//   node main.ts  (run by the grader as `node /bot/main.ts`)

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- parameters (round numbers from the leaderboard pattern + literature) ---
const DIP_R24_BPS = -500; // 24-bar return at or below -5% ...
const DIP_R8_FAST_BPS = -250; // ... while the last 8 bars fell at least 2.5% (a washout, not a slow bleed)
const DIP_R8_BPS = -450; // 8-bar return at or below -4.5% ...
const DIP_R24_CONFIRM_BPS = -200; // ... while still 2% down over 24 bars
const TREND_R24_BPS = 200; // trend-dip: the asset trends up over 24 bars ...
const TREND_R8_BPS = -200; // ... and just pulled back at least 2% over 8 bars
const MOM_R24_BPS = 500; // momentum entry: 24-bar return at or above +5%
const BREADTH_MOM = 5; // breadth >= 5 enables momentum entries
const BREADTH_DIP_ONLY = 1; // breadth <= 1 disables momentum entries
const MAX_POSITIONS = 4; // slots; 4 x 25% = fully invested
const TARGET_WEIGHT_BPS = 2500; // 25% of equity per position (the cap)
const DIP_TP_BPS = 400; // dip take profit +4% from fill: bank half here ...
const DIP_TP2_BPS = 800; // ... and let the other half ride to +8%
const DIP_TRAIL_BPS = -300; // runner trailing stop -3% from its peak
const DIP_MAX_HOLD_RUNNER = 14; // runner time stop, bars
const DIP_SL_BPS = -550; // dip stop loss -5.5% from fill
const DIP_MAX_HOLD = 10; // dip time stop, bars
const MOM_TRAIL_BPS = -400; // momentum trailing stop -4% from peak
const SMA_BARS = 12; // short average for the trend filter
const MAX_SLIPPAGE_BPS = 1000; // 10%: hourly gaps (~1%) never reject us
const MIN_HISTORY_BARS = 24; // no entries before 24 bars of history exist

/** Close history per symbol, indexed by batch seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Live trade state per held symbol, keyed from our own buy fills. */
interface Trade { kind: 'dip' | 'mom'; entry: bigint; peak: bigint; seq: number; staged?: boolean }
const trades = new Map<string, Trade>();
/** Last bar a symbol's sell filled: no re-entry for 6 bars after an exit,
 *  so a stopped-out dip is not bought straight back into the same fall. */
const cooldown = new Map<string, number>();
const COOLDOWN_BARS = 6;
/** Buys chosen on a sell bar, to send on the next batch (proceeds in cash). */
let pendingBuys: { symbol: string; kind: 'dip' | 'mom' }[] | null = null;

const symbols = (state: BarsState): string[] => state.hello.symbols.map((s) => s.symbol);

/** Return of `symbol` over `bars` bars ending at `seq`, in bps (truncated), or null without the history. */
function retBps(symbol: string, seq: number, bars: number): bigint | null {
  const h = closes.get(symbol);
  if (!h) return null;
  const now = h[seq];
  const then = h[seq - bars];
  if (now === undefined || now === null || then === undefined || then === null || then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

/** 12-bar simple average of closes ending at `seq`, or null without the history. */
function sma(symbol: string, seq: number): bigint | null {
  const h = closes.get(symbol);
  if (!h) return null;
  let sum = 0n;
  for (let i = 0; i < SMA_BARS; i++) {
    const c = h[seq - i];
    if (c === undefined || c === null) return null;
    sum += c;
  }
  return sum / BigInt(SMA_BARS);
}

/** How many assets are up over 24 bars (8 bars while 24 are unavailable). */
function breadth(state: BarsState, seq: number): number {
  let n = 0;
  for (const s of symbols(state)) {
    const r = retBps(s, seq, 24) ?? retBps(s, seq, 8);
    if (r !== null && r > 0n) n++;
  }
  return n;
}

function dipSignal(state: BarsState, seq: number, symbol: string): boolean {
  if (seq < MIN_HISTORY_BARS) return false;
  const r24 = retBps(symbol, seq, 24);
  const r8 = retBps(symbol, seq, 8);
  // Plain washout: deeply down over 24 bars (no velocity or reclaim filter).
  if (r24 !== null && r24 <= BigInt(DIP_R24_BPS)) return true;
  if (r8 !== null && r8 <= BigInt(DIP_R8_BPS) && r24 !== null && r24 <= BigInt(DIP_R24_CONFIRM_BPS)) return true;
  // Trend-dip: the asset trends up over 24 bars but just pulled back — buying
  // the pullback inside an uptrend is the rally-regime entry, so the bot is
  // not stranded in cash when the final window rallies.
  if (r24 !== null && r24 >= BigInt(TREND_R24_BPS) && r8 !== null && r8 <= BigInt(TREND_R8_BPS)) return true;
  return false;
}

function momSignal(state: BarsState, seq: number, symbol: string): boolean {
  if (seq < MIN_HISTORY_BARS) return false;
  const r24 = retBps(symbol, seq, 24);
  if (r24 === null || r24 < BigInt(MOM_R24_BPS)) return false;
  const r8 = retBps(symbol, seq, 8);
  if (r8 === null || r8 <= 0n) return false; // still rising short-term, not rolling over
  const avg = sma(symbol, seq);
  const now = state.close(symbol);
  if (avg === null || now === null) return false;
  return now > avg;
}

/** Exit orders for every held position whose rule fired. */
function exits(state: BarsState, seq: number): SellInput[] {
  const out: SellInput[] = [];
  for (const [symbol, p] of state.positions) {
    const t = trades.get(symbol);
    const now = state.close(symbol);
    if (now === null) continue;
    let sell = false;
    let partial = false;
    if (t !== undefined) {
      if (t.kind === 'dip') {
        if (t.staged) {
          // Runner: ride to +8%, trail -3% from the peak, or time-stop.
          if (now * 10000n >= t.entry * BigInt(10000 + DIP_TP2_BPS)) sell = true;
          else if (now * 10000n <= t.peak * BigInt(10000 + DIP_TRAIL_BPS)) sell = true;
          else if (now * 10000n <= t.entry * BigInt(10000 + DIP_SL_BPS)) sell = true;
          else if (seq - t.seq >= DIP_MAX_HOLD_RUNNER) sell = true;
        } else if (now * 10000n >= t.entry * BigInt(10000 + DIP_TP_BPS)) {
          // First take-profit: bank half, let half ride.
          partial = true;
          sell = true;
        } else if (now * 10000n <= t.entry * BigInt(10000 + DIP_SL_BPS)) sell = true; // stop loss
        else if (seq - t.seq >= DIP_MAX_HOLD) sell = true; // time stop
      } else {
        const r24 = retBps(symbol, seq, 24);
        const avg = sma(symbol, seq);
        if (r24 !== null && r24 < 0n) sell = true; // trend broke
        else if (avg !== null && now < avg) sell = true; // under the average
        else if (now * 10000n <= t.peak * BigInt(10000 + MOM_TRAIL_BPS)) sell = true; // trailing stop
      }
      if (now > t.peak) t.peak = now;
    } else {
      // No fill recorded for this position (should not happen): hold it.
      sell = false;
    }
    if (sell) {
      if (partial) {
        // Bank half now; the rest keeps running under the staged rules.
        t!.staged = true;
        t!.peak = now;
        out.push({ side: 'sell', symbol, qty: p.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else {
        out.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return out;
}

/** Ranked entry candidates for the free slots, best first. `extraFree` counts
 *  positions being sold on this very bar, whose slots open up next bar. */
function candidates(state: BarsState, seq: number, extraFree = 0): { symbol: string; kind: 'dip' | 'mom' }[] {
  const b = breadth(state, seq);
  const free = MAX_POSITIONS - state.positions.size + extraFree;
  if (free <= 0) return [];
  const held = new Set(state.positions.keys());
  const dip: { symbol: string; score: bigint }[] = [];
  const mom: { symbol: string; score: bigint }[] = [];
  for (const s of symbols(state)) {
    if (held.has(s) || state.close(s) === null) continue;
    const cooled = cooldown.get(s);
    if (cooled !== undefined && seq - cooled < COOLDOWN_BARS) continue;
    if (dipSignal(state, seq, s)) {
      const r24 = retBps(s, seq, 24) ?? 0n;
      const r8 = retBps(s, seq, 8) ?? 0n;
      dip.push({ symbol: s, score: r24 < r8 ? r24 : r8 }); // deepest dip first
    }
    if (b > BREADTH_DIP_ONLY && momSignal(state, seq, s)) {
      mom.push({ symbol: s, score: retBps(s, seq, 24) ?? 0n }); // strongest first
    }
  }
  dip.sort((x, y) => (x.score < y.score ? -1 : x.score > y.score ? 1 : 0));
  mom.sort((x, y) => (x.score > y.score ? -1 : x.score < y.score ? 1 : 0));
  // In a broad rally momentum leads; otherwise the dip sleeve leads.
  const ordered = b >= BREADTH_MOM
    ? [...mom.map((m) => ({ symbol: m.symbol, kind: 'mom' as const })), ...dip.map((d) => ({ symbol: d.symbol, kind: 'dip' as const }))]
    : [...dip.map((d) => ({ symbol: d.symbol, kind: 'dip' as const })), ...mom.map((m) => ({ symbol: m.symbol, kind: 'mom' as const }))];
  return ordered.slice(0, free);
}

/** Size the buys: split the cash evenly over the incoming symbols, capped at 25% of equity each. */
function buys(state: BarsState, picks: { symbol: string; kind: 'dip' | 'mom' }[]): BuyInput[] {
  const room = MAX_POSITIONS - state.positions.size;
  const coming = picks.filter((p) => !state.positions.has(p.symbol) && state.close(p.symbol) !== null).slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(TARGET_WEIGHT_BPS) * state.equity) / 10000n;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return coming.map((p) => ({
    side: 'buy',
    symbol: p.symbol,
    notional_quote_units: slice,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: `${p.kind}-${p.symbol}-${state.seq}`,
  }));
}

await runBars({
  onBatch(state, batch) {
    for (const s of symbols(state)) {
      const h = closes.get(s) ?? [];
      h.push(state.close(s));
      closes.set(s, h);
    }
    // Record our fills: entry price / kind / peak for every buy that landed.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const kind = f.client_id.startsWith('mom-') ? 'mom' : 'dip';
        trades.set(f.symbol, { kind, entry: BigInt(f.price), peak: BigInt(f.price), seq: batch.seq });
      } else if (!state.positions.has(f.symbol)) {
        // Fully closed (a staged partial sell still holds the rest).
        trades.delete(f.symbol);
        cooldown.set(f.symbol, batch.seq);
      }
    }
    if (state.warmingUp) return [];
    // Buys chosen on the previous (sell) bar go out now, re-validated.
    if (pendingBuys !== null) {
      const picks = pendingBuys;
      pendingBuys = null;
      const fresh = candidates(state, batch.seq);
      const keep = picks.filter((p) => fresh.some((c) => c.symbol === p.symbol));
      return buys(state, keep);
    }
    const sells: OrderInput[] = exits(state, batch.seq);
    if (sells.length === 0) return buys(state, candidates(state, batch.seq));
    // Sells today, buys tomorrow: the proceeds land at the next open.
    pendingBuys = candidates(state, batch.seq, sells.length);
    return sells;
  },
});
