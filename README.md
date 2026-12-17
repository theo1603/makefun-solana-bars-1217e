[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/theo1603/makefun-solana-bars-1217e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/theo1603/makefun-solana-bars-1217e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

# Seeded Momentum Rotation — Solana Hourly Bars

A deterministic paper-trading bot for make.fun's `solana-bars-1h` replay
harness (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 10,000 USDC
capital, hourly bars, long-only, 25% max weight per asset).

## Strategy

The house buy-and-hold baseline buys an equal slice of all seven assets on
the first tradable bar and never trades again. This bot starts from exactly
that seeded basket — so it tracks the baseline while it has no history —
then rotates every 12 bars toward whatever is actually trending:

- **Score:** volatility-normalised log returns over 3h/6h/12h (weights
  1/2/2), so a quiet steady climb outranks a noisy spike of the same size.
- **Targets:** the top 4 assets with a positive score, sized inverse to
  their 12h hourly volatility and capped at the 25% weight limit. In a
  broad uptrend that is ~100% invested; in a broad downtrend the
  positive-score gate leaves capital in cash instead of riding the basket
  down like the baseline.
- **Mechanical exits:** a 3% stop from average entry and a 2.5% trailing
  stop from the highest close since entry, checked every bar. Stopped-out
  assets are only reconsidered at the next rotation, avoiding whipsaw
  re-entries.
- **Churn control:** trims/top-ups only when a position is more than 5% of
  equity away from target, so the 10bps fee and 5bps slippage are not
  spent on cosmetic rebalancing. Rotation sells are sent one bar before
  the buys they fund, since sale proceeds cannot fund same-reply buys.

Decisions depend only on bar closes and account state — no clock, no
randomness, no network — so the two sandbox runs produce byte-identical
action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` bot shim,
  copied unchanged

## Development-window result

On the kit's published dev window (`grade-local`, process driver): net PnL
about **−343 USDC** vs buy-and-hold's **−869 USDC**, 40 trades, max
drawdown 3.7%, deterministic across both runs. The dev window is a broad
downtrend, so the edge there is mostly loss avoidance; the final 72h window
is unseen.
