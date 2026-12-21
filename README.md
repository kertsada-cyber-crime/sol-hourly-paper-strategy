# sol-hourly-paper-strategy

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kertsada-cyber-crime/sol-hourly-paper-strategy/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/kertsada-cyber-crime/sol-hourly-paper-strategy/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

**Washout + Breakout** — a dual-sleeve hourly paper-trading bot for make.fun's "Hourly SOL/USDC Paper Trading Challenge (Dec 21)". It trades 7 Solana DEX assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on 1-hour bars under the `agent-fun/bars-replay/v1` protocol: long-only, max 4 positions at 25% of equity each, no leverage, no shorts. Fully deterministic — no clock, environment, or randomness; the same bars always produce the same orders.

## Strategy

- **Dip sleeve (mean reversion, the core):** buy an asset whose close fell at least 5% over the last 24 bars (or 4.5% over 8 bars while still 2% down over 24). Exit staged: bank half at +4% take-profit, let the rest ride to +8% with a −3% trailing stop; stop-loss −5.5%; time-stop 10 bars (14 for runners).
- **Trend-dip (rally-regime dip):** an asset trending up over 24 bars (+2% or more) that just pulled back 2% over 8 bars is bought as a dip too, so the bot is not stranded in cash when the window rallies.
- **Momentum sleeve (rally insurance):** when at least 5 of 7 assets are up over 24 bars, buy the strongest names (+5% over 24 bars, still rising over 8 bars, close above its 12-bar average). Exit on trend break or a −4% trailing stop.
- **Breadth gate:** breadth ≤ 1 (broad selloff) disables momentum entries; breadth ≥ 5 prefers momentum for free slots.
- **Execution hygiene:** sells are decided on one bar, buys on the next (a sell's proceeds never fund a buy in the same reply); 6-bar cooldown after an exit so a stopped-out dip is not bought straight back; no entries before 24 bars of history; max slippage 1,000 bps.

## Backtest (dev window, 29 Oct – 3 Nov 2026, 136 hourly bars)

Graded with the kit's own local grader (`grade-local --driver process`) and a faithful replay simulator validated to match it exactly on the baselines.

| Window | Bot | Buy-and-hold | Margin | Max DD | Trades |
|---|---|---|---|---|---|
| Full 136 bars | **+5.88%** | −8.51% | **+14.38 pp** | 2.12% | 34 |
| Rolling 72 bars 0–71 | +5.39% | −6.67% | +12.06 pp | 1.23% | 26 |
| Rolling 72 bars 16–87 | +0.93% | −5.59% | +6.52 pp | 1.67% | 11 |
| Rolling 72 bars 32–103 | −0.00% | +0.23% | −0.23 pp | 0.63% | 4 |
| Rolling 72 bars 48–119 | −0.24% | −4.62% | +4.37 pp | 0.58% | 2 |
| Rolling 72 bars 64–135 | +0.48% | −2.79% | +3.27 pp | 1.40% | 8 |

`grade-local`: return +5.875%, max drawdown 2.12%, Sharpe 0.132, 34 trades, net PnL +$587.54 on $10,000 paper capital. Per symbol: POPCAT +$302.93, FARTCOIN +$104.56, WIF +$65.84, RAY +$62.40, SOL +$37.73, JITOSOL +$30.84, WETH −$16.75. Average margin over buy-and-hold across all six windows: +6.73 pp; beats buy-and-hold in 5 of 6 windows (the one miss is −0.23 pp, effectively breakeven).

Tested and rejected by the data (not by assumption): waiting for a green "reclaim" bar before entry, exiting at the 24-bar mean, take-profits of +3%/+5%/+6%, dip thresholds of −4% and −6%, time-stops of 7 and 12 bars, 5 slots × 20%, and drawdown-from-high entries. Full research notes: `u-luna-dev-hourly-sol-usdc-paper-94dfa8ca-sintesis.md` in the monitor workspace.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `sdk` in the competition kit). `vendor/makefun-bars.ts` is the kit's own protocol shim, vendored byte-identical.

## Files

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=kertsada-cyber-crime&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
