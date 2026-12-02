// Trend Rider: a causal breakout-and-trail bot for the stocks race.
//
// The idea, in one paragraph: tokenized-stock pools move in bursts — long flat
// stretches broken by sharp directional runs (most of them in NVDAX and TSLAX,
// the two volatile names). This bot waits for a genuine breakout — the close
// above its 120-bar high, with the last 30 minutes moving efficiently in one
// direction and the 30-minute return clear of noise (above 0.5× its recent
// standard deviation) — then rides the run with
// a staged entry (four tranches on confirming bars), staged profit-taking
// (a third off at +2.5%, a third at +4.5%), and a 100 bp trailing stop under
// the peak. It never re-enters a symbol below the peak its last position
// reached, so a faded breakout cannot suck it back in, and it stops opening
// new positions while equity sits more than 5% under its peak (drawdown
// brake). It holds at most three names at once, ranked by 30-minute return,
// sized 50 / 30 / 20 percent of equity. Everything is decided from the bars
// already received; no clock, no network, no randomness — two runs on the
// same data produce identical orders.
//
// Costs matter here: a full-size round trip pays roughly 42 bp in fee,
// slippage and pool impact, so the bot only trades moves big enough to clear
// that, and it sizes with the pool depth in mind (orders are capped at the
// 50%-of-equity position limit the harness enforces).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tuned constants (validated on the dev window in /tmp, see README) ---
const LOOKBACK = 120; // breakout above the high of the previous 120 bars
const BREAKOUT_BPS = 5; // ... by at least 5 bp
const EFF_WINDOW = 30; // efficiency measured over the last 30 bars
const EFF_MIN = 0.4; // ... at least 0.40 of the path must be net move
const MOM_MULT = 0.5; // 30-bar return must beat 0.5x its recent std dev
const SD_WINDOW = 60; // std dev measured over the last 60 30-bar returns
const TRAIL_BPS = 100; // trailing stop: 100 bp under the running peak
const TP1_BPS = 250; // first profit target: +2.5%
const TP2_BPS = 450; // second profit target: +4.5%
const TP_ALL_BPS = 600; // take everything at +6%
const HARD_SL_BPS = 200; // hard stop: -2% from entry
const EXIT_FRAC_NUM = 34n; // each profit target sells 34% of what is held
const EXIT_FRAC_DEN = 100n;
const ALLOCS_BPS = [5000, 3000, 2000]; // equity share for rank 1/2/3 signals
const TRANCHE_FRACS_BPS = [4000, 3000, 2000, 1000]; // entry split over 4 bars
const REENTRY_BPS = 2; // re-entry needs a close above the last peak + 2 bp
const BRAKE_BPS = 500; // drawdown brake: 5% under the equity peak
const MAX_SLIPPAGE_BPS = 400; // 4%: covers any honest 1-minute move
const BPS = 10000n;

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

interface SymbolState {
  closes: number[]; // closes in USDC, oldest first
  peak: number; // running peak since entry (USDC), 0 when flat
  exitPeak: number; // peak reached by the last exited position
  stage: number; // profit targets taken: 0, 1 or 2
  tranchesLeft: number; // entry tranches still to buy
  allocBps: number; // equity share (bps) allocated to this position
  entryPx: number; // close at which the position was opened
  lastTrancheSeq: number; // batch seq of the latest entry tranche
}

function newSymbolState(): SymbolState {
  return {
    closes: [],
    peak: 0,
    exitPeak: 0,
    stage: 0,
    tranchesLeft: 0,
    allocBps: 0,
    entryPx: 0,
    lastTrancheSeq: -1e9,
  };
}

const per: Map<string, SymbolState> = new Map(SYMBOLS.map((s) => [s, newSymbolState()]));
let equityPeak = 0n;

function logReturn(now: number, then: number): number {
  return Math.log(now / then);
}

/** Efficiency over the last `w` bars: |net move| / total path length. */
function efficiency(c: number[], i: number, w: number): number {
  let path = 0;
  for (let j = i - w + 1; j <= i; j++) path += Math.abs(c[j] - c[j - 1]);
  if (path === 0) return 0;
  return Math.abs(c[i] - c[i - w]) / path;
}

/** Std dev of the 30-bar log returns ending at bar i, over the last SD_WINDOW values. */
function ret30Std(c: number[], i: number): number {
  const vals: number[] = [];
  for (let j = Math.max(30, i - SD_WINDOW); j <= i; j++) {
    vals.push(logReturn(c[j], c[j - 30]));
  }
  if (vals.length < 2) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / vals.length;
  return Math.sqrt(variance);
}

runBars({
  onBatch(state: BarsState, batch: Batch) {
    const seq = batch.seq;
    if (state.warmingUp) return [];

    // Fold this batch's bars into the close histories (only bars actually sent).
    for (const b of batch.bars) {
      const st = per.get(b.symbol);
      if (!st) continue;
      const scale = state.symbols.get(b.symbol)?.price_scale ?? 7;
      st.closes.push(Number(b.c) / 10 ** scale);
    }

    const equity = state.equity;
    if (equity > equityPeak) equityPeak = equity;
    const braking =
      equityPeak > 0n && (equityPeak - equity) * BPS > BigInt(BRAKE_BPS) * equityPeak;

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const held = (s: string): bigint => state.positions.get(s)?.qty ?? 0n;
    /** Entry price in USDC per token, from the harness-reported cost basis. */
    const entryPxOf = (s: string): number => {
      const p = state.positions.get(s);
      const sym = state.symbols.get(s);
      if (!p || p.qty === 0n || !sym) return 0;
      // cost is micro-USDC for qty raw units: price = cost * 10^qty_scale / (qty * 10^quote_scale).
      return (
        (Number(p.cost) * 10 ** sym.qty_scale) /
        (Number(p.qty) * 10 ** state.hello.capital.quote_scale)
      );
    };

    // --- exits: staged profit-taking, hard stop, trailing stop ---
    for (const s of SYMBOLS) {
      const st = per.get(s)!;
      const qty = held(s);
      if (qty <= 0n) continue;
      const c = st.closes;
      if (c.length === 0) continue;
      const price = c[c.length - 1];
      const entry = entryPxOf(s);
      if (entry <= 0) continue;
      if (price > st.peak) st.peak = price;
      const retBps = ((price - entry) / entry) * 10000;
      const sellAll = (): void => {
        orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        st.exitPeak = st.peak;
        st.peak = 0;
        st.stage = 0;
        st.tranchesLeft = 0;
      };
      if (retBps >= TP_ALL_BPS || retBps <= -HARD_SL_BPS) {
        sellAll();
      } else if (st.stage === 0 && retBps >= TP1_BPS) {
        const q = (qty * EXIT_FRAC_NUM) / EXIT_FRAC_DEN;
        if (q > 0n) orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        st.stage = 1;
      } else if (st.stage === 1 && retBps >= TP2_BPS) {
        const q = (qty * EXIT_FRAC_NUM) / EXIT_FRAC_DEN;
        if (q > 0n) orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        st.stage = 2;
      } else if (price <= st.peak * (1 - TRAIL_BPS / 10000)) {
        sellAll();
      }
    }

    // --- continuation tranches: complete a position on confirming bars ---
    for (const s of SYMBOLS) {
      const st = per.get(s)!;
      if (st.tranchesLeft <= 0 || held(s) <= 0n) continue;
      if (seq - st.lastTrancheSeq < 1) continue;
      const c = st.closes;
      if (c.length === 0) continue;
      const price = c[c.length - 1];
      if (price < st.entryPx) continue;
      const fracBps = TRANCHE_FRACS_BPS[TRANCHE_FRACS_BPS.length - st.tranchesLeft];
      let size = (equity * BigInt(st.allocBps) * BigInt(fracBps)) / (BPS * BPS);
      const room = state.weightRoom(s);
      if (size > room) size = room;
      if (size > cashLeft) size = cashLeft;
      if (size >= 1_000_000n) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= size;
        st.tranchesLeft -= 1;
        st.lastTrancheSeq = seq;
      }
    }

    // --- fresh entries: ranked breakout signals ---
    if (!braking) {
      const candidates: { symbol: string; ret30: number }[] = [];
      for (const s of SYMBOLS) {
        const st = per.get(s)!;
        const c = st.closes;
        if (c.length < LOOKBACK + 1 || held(s) > 0n) continue;
        const price = c[c.length - 1];
        let hi = 0;
        for (let j = c.length - LOOKBACK - 1; j < c.length - 1; j++) hi = Math.max(hi, c[j]);
        const breakout = price > hi * (1 + BREAKOUT_BPS / 10000);
        const eff = efficiency(c, c.length - 1, EFF_WINDOW);
        const ret30 = logReturn(price, c[c.length - 31]);
        const sd = ret30Std(c, c.length - 1);
        const momOk = ret30 > MOM_MULT * sd;
        const newHigh = st.exitPeak <= 0 || price > st.exitPeak * (1 + REENTRY_BPS / 10000);
        if (breakout && eff >= EFF_MIN && momOk && newHigh) {
          candidates.push({ symbol: s, ret30 });
        }
      }
      candidates.sort((a, b) => b.ret30 - a.ret30 || (a.symbol < b.symbol ? -1 : 1));
      for (let rank = 0; rank < Math.min(3, candidates.length); rank++) {
        const { symbol: s } = candidates[rank];
        const st = per.get(s)!;
        const allocBps = ALLOCS_BPS[rank];
        let size = (equity * BigInt(allocBps) * BigInt(TRANCHE_FRACS_BPS[0])) / (BPS * BPS);
        const room = state.weightRoom(s);
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size >= 1_000_000n) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= size;
          const c = st.closes;
          st.peak = c[c.length - 1];
          st.allocBps = allocBps;
          st.entryPx = c[c.length - 1];
          st.tranchesLeft = TRANCHE_FRACS_BPS.length - 1;
          st.lastTrancheSeq = seq;
          st.stage = 0;
        }
      }
    }

    return orders;
  },
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
