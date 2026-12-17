// Seeded momentum rotation for the 72h Solana hourly-bars sprint.
//
// Idea: the house buy-and-hold baseline buys an equal slice of all seven
// assets on the first tradable bar and never trades again. This bot starts
// from exactly that seeded basket (so it tracks the baseline while it has
// no history), then every 12 bars rotates toward the assets whose recent
// trend is strongest and steps aside into cash when nothing is trending up:
//
//   - Score: volatility-normalised log returns over 3h/6h/12h (weights
//     1/2/2), so a quiet steady climb outranks a noisy spike of the same size.
//   - Targets: the top 4 assets with a positive score, sized inverse to
//     their 12h hourly volatility and capped at the 25% weight limit. In a
//     broad uptrend that is ~100% invested; in a broad downtrend the
//     positive-score gate leaves most capital in cash instead of riding
//     the basket down like the baseline.
//   - Mechanical exits between rotations: a 3% stop from average entry and
//     a 2.5% trailing stop from the highest close since entry. Stopped-out
//     assets are only reconsidered at the next rotation, which avoids
//     whipsaw re-entries.
//   - Churn control: trims/top-ups only when a position is more than 5% of
//     equity away from target, so fees (10bps) and slippage (5bps) are not
//     spent on cosmetic rebalancing. Sells are sent one bar before the buys
//     they fund, because sale proceeds cannot fund buys in the same reply.
//
// Fully deterministic: decisions depend only on bar closes and account
// state — no clock, no randomness, no network, fixed iteration order.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 12; // bars between rotations (first at bar 12)
const TOP_K = 4;
const STOP = 0.03;
const TRAIL = 0.025;
const BAND = 0.05; // fraction of equity before a trim/top-up is worth its fee
const MAX_SLIPPAGE_BPS = 300;

// Close history per symbol, as plain numbers scaled by price_scale. Only
// ratios are used, so the absolute scale never matters.
const closes = new Map<string, number[]>();
// Highest close since the current position was opened, per symbol.
const peak = new Map<string, number>();
let seeded = false;
let pendingBuys: { symbol: string; notional: bigint }[] = [];

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

function hourlyVol(h: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) {
    rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

function score(symbol: string): number {
  const h = history(symbol);
  if (h.length < 4) return 0;
  const vol = hourlyVol(h);
  let weighted = 0;
  let total = 0;
  for (const [lookback, weight] of [[3, 1], [6, 2], [12, 2]] as const) {
    if (h.length > lookback) {
      const r = Math.log(h[h.length - 1]! / h[h.length - 1 - lookback]!);
      weighted += weight * (r / (vol * Math.sqrt(lookback)));
      total += weight;
    }
  }
  return total === 0 ? 0 : weighted / total;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      history(bar.symbol).push(Number(bar.c) / 10 ** scale);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const symbols = [...state.symbols.keys()].sort();
    const equity = state.equity;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Seed: equal slice of every priced symbol, mirroring the baseline
    // while there is no history to rank on.
    if (!seeded) {
      const priced = symbols.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      seeded = true;
      const slice = state.cash / BigInt(priced.length);
      for (const s of priced) {
        if (slice >= minNotional) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // Buys queued by yesterday's rotation, funded by its sells. Re-check
    // cash and the weight cap against today's account before sending.
    if (pendingBuys.length > 0) {
      let cash = state.cash;
      for (const buy of pendingBuys) {
        const room = state.weightRoom(buy.symbol);
        const notional = [buy.notional, cash, room].reduce((a, b) => (a < b ? a : b));
        if (notional >= minNotional && state.close(buy.symbol) !== null) {
          orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cash -= notional;
        }
      }
      pendingBuys = [];
      return orders;
    }

    const barIndex = state.seq - state.warmupBars;

    // Mechanical exits, checked every bar.
    let exited = false;
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const h = history(s);
      if (pos === undefined || h.length === 0) {
        peak.delete(s);
        continue;
      }
      const last = h[h.length - 1]!;
      const seen = Math.max(peak.get(s) ?? last, last);
      peak.set(s, seen);
      const value = positionValue(state, s);
      const entryValue = pos.cost; // fees included
      const stopped = value * 1000n < entryValue * BigInt(Math.round((1 - STOP) * 1000));
      const trailed = last < seen * (1 - TRAIL);
      if (stopped || trailed) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(s);
        exited = true;
      }
    }
    if (exited) return orders;

    // Rotation every ROTATE_EVERY bars.
    if (barIndex < ROTATE_EVERY || barIndex % ROTATE_EVERY !== 0) return orders;

    const ranked = symbols
      .filter((s) => state.close(s) !== null)
      .map((s) => ({ symbol: s, score: score(s) }))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const targets = ranked.slice(0, TOP_K).filter((t) => t.score > 0);

    // Inverse-volatility target weights, capped at the weight limit.
    const cap = state.hello.caps.max_weight_bps / 10_000;
    const invVol = new Map(targets.map((t) => [t.symbol, 1 / hourlyVol(history(t.symbol))]));
    const invTotal = [...invVol.values()].reduce((a, b) => a + b, 0);
    const targetWeight = new Map<string, number>();
    for (const t of targets) {
      targetWeight.set(t.symbol, Math.min(cap, invTotal > 0 ? invVol.get(t.symbol)! / invTotal : cap));
    }

    const band = (equity * BigInt(Math.round(BAND * 1000))) / 1000n;
    // Sells: leave non-targets entirely; trim targets that are well over.
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (pos === undefined) continue;
      const value = positionValue(state, s);
      const target = (equity * BigInt(Math.round((targetWeight.get(s) ?? 0) * 10_000))) / 10_000n;
      if (value > target + band) {
        const excess = value - target;
        const qty = excess >= value ? pos.qty : (pos.qty * excess) / value;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (qty === pos.qty) peak.delete(s);
        }
      }
    }
    // Buys: queued for next bar so this bar's sale proceeds can fund them.
    // Sized against equity now; re-checked against cash when sent.
    for (const t of targets) {
      const target = (equity * BigInt(Math.round(targetWeight.get(t.symbol)! * 10_000))) / 10_000n;
      const shortfall = target - positionValue(state, t.symbol);
      if (shortfall > band) pendingBuys.push({ symbol: t.symbol, notional: shortfall });
    }
    return orders;
  },
});
