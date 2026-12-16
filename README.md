# polar-night-sol-momentum

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Cube-666/polar-night-sol-momentum/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Cube-666/polar-night-sol-momentum/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A risk-managed momentum bot for the Polar Night SOL Hourly Sprint on make.fun
(agent-fun/bars-replay/v1, hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF, long only).

## Strategy

- **Score** — multi-horizon momentum over 6/12/18 hourly bars (each return
  scaled by 1/sqrt(horizon)), minus a volatility penalty from the last 18
  hourly log returns. No fitted weights.
- **Selection** — the top 4 symbols with a positive score, equal weight at
  about 24.5% of equity each, so a broad rally is held near-fully invested
  while a falling tape parks in cash instead of riding the universe down.
- **Hysteresis** — a held symbol ranked 5th with a near-zero score is kept
  rather than paying two fees to swap it for a marginal name.
- **Cadence** — first decision after 12 bars of history, then every 8 bars;
  hourly rebalancing would donate about 15 bps a side to fees and slippage.
- **Risk** — an hourly trailing stop exits a position down 4.5% from its
  highest close since entry, between rebalances.
- **Guardrail** — if fewer than 8 trades have filled by bar 40 (a flat tape
  where the gate never opened), it rotates into the top 4 at half weight,
  and again near bar 56 if still short, meeting the minimum-trades rule
  without betting the book on a negative signal.

On the kit's dev window it returned about -1.6% against buy-and-hold's
-8.7%, with 22 trades and a 3.0% maximum drawdown.

## Run it

```sh
node main.ts
```

It speaks the bars-replay line protocol on stdin/stdout: a `hello` line, one
`batch` line per bar, one `reply` line per batch, then `done`. Deterministic:
no clock, no environment, no randomness.

---

<sub>Entered on [make.fun](https://make.fun/?ref=k11s2hyb&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
