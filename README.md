# solana-breakout-rotation-bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/miamiacat/solana-breakout-rotation-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/miamiacat/solana-breakout-rotation-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript paper-trading bot for hourly Solana token bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Breakout Rotation concentrates in the top-4 names by fast 6/12/24h momentum, scales exposure with the cross-sectional 12h trend (`clamp(0.30 + 15*med12, 0.15, 1)`), first rebalances at bar 12 then every 12 bars with a 6% no-trade band to limit fees and pool impact, and cuts positions on a 5% stop. The goal is to beat an equal-weight buy-and-hold baseline by concentrating in the strongest movers.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via
the vendored SDK shim in `vendor/makefun-bars.ts` (unchanged from the kit).
It is fully deterministic: no clock, no randomness, no network, no files.
Paper money only; no real funds are traded.

## Layout

- `main.ts` — the strategy (indicators, regime gate, rebalancer, risk exits)
- `vendor/makefun-bars.ts` — make.fun bars-replay SDK shim, unchanged

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
