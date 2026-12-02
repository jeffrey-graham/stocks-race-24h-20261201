# stocks-race-24h-20261201

[![make.fun · stocks-race-24h-20261201-0400](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261201-0400/jeffrey-graham/stocks-race-24h-20261201/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261201-0400/jeffrey-graham/stocks-race-24h-20261201/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)

Deterministic, strictly causal Node 22 trading bot built for the [make.fun `stocks-race-24h-20261201-0400`](https://make.fun/bounty/stocks-race-24h-20261201-0400) Solana xStocks live 24-hour race (`NVDAX`, `QQQX`, `SPYX`, `TSLAX` against `USDC` on Raydium CLMM pools).

## Strategy Architecture

All indicator state and execution logic live in `strategy.ts`, invoked via `main.ts` using the vendored `agent-fun/bars-replay/v1` protocol shim (`vendor/makefun-bars.ts`) with zero external dependencies.

1. **Median-3 De-Wicking Filter:** Indicators operate on a causal 3-bar running median of closes to reject isolated 1-minute CLMM liquidity spikes without adding multi-bar lag.
2. **Volatility-Normalized Multi-Scale Trend:** Combines `EMA(18) / EMA(55) / EMA(165)`, cumulative session TWAP anchor, realized 1-hour volatility scaling, and `ER(90)` Kaufman Efficiency Ratio to select up to two high-conviction leaders while filtering low-amplitude noise.
3. **Broad-Index Regime Shield:** Tracks the composite equity tape from `QQQX` and `SPYX` to tighten profit protection on inverted-V reversals and raise entry thresholds during broad risk-off selloffs.
4. **Bounded Chop Throttle & Convex Pyramiding:** Tracks per-symbol EMA crossing choppiness and realized stop-outs (bounded by a ceiling) to shrink initial probe weights on whipsaw days, while pyramiding only winning, non-parabolic trends up to `47.5%` equity per position (safe headroom under the `50%` cap).
5. **Broad-Recovery Bottom Rebound Promotion:** Selectively enters confirmed post-flush reversals only when broad indices are not in a deep downtrend and the asset is not a lone dispersion loser, seamlessly promoting winners into full trend holds.
6. **Depth-Aware Multi-Bar TWAP Execution, End-of-Window Unwind & Risk Governor:** Slices entries and exits dynamically against live pool depth (`c_depth`), unwinds remaining inventory across bars `1431..1438` (zero orders on bar `1439`) to avoid lump-sum close impact, escalates urgent exit slippage on gap shocks, reserves `$5.00` cash until `22` fills are reached so micro-probes can never be starved on divergent bull days, enforces tiered drawdown throttling, and pre-flight validates every protocol cap (`cash`, `max_weight_bps`, `min_notional`, `max_orders_per_bar`, `after_end`).

## Running Locally

```bash
node <kit>/cli/makefun.mjs grade-local --driver process --kit <kit> --bot .
```

## License

MIT
