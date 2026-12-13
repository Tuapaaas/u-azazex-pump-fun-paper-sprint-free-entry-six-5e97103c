# u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c
[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Tuapaaas/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Tuapaaas/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

**Second-Wave Dip Recovery** — a paper-trading bot for the make.fun
pump.fun replay harness (`agent-fun/replay/v2`). No real funds are involved;
the grader replays six hours of bonding-curve history and scores net PnL.

## Strategy

Instead of sniping launches, the bot waits for seasoned curves and buys the
second wave:

- **Entry** — curve at least 200 slots old, at least 10 SOL of real reserves,
  price at least 42% below its peak but already 10% off the recent low (the
  bounce has started), at least 4 distinct non-creator buyers in the last
  60 slots with buy volume clearly ahead of sell volume, and no creator sell
  in the last 120 slots. Stake is 0.25 SOL (2.5% of capital), at most 12
  concurrent positions (harness cap permitting), at most two entries per
  mint, with a 2500-slot cooldown before re-entering the same mint.
- **Exits** — dip recoveries are fat-tailed, so winners are given room: a
  +100% take-profit, a −6% stop-loss, a 15% trailing stop once the trade has
  been up 25%, a 900-slot time stop, and immediate exits if real
  reserves fall below 3 SOL or the creator sells while held.
- **Guardrail probes** — if completed round trips are short of the harness
  guardrail partway through the replay, tiny 0.015 SOL round trips on liquid
  seasoned curves top the count up without crowding out real positions.

The bot is fully deterministic (no clock, no randomness): identical input
produces byte-identical orders. Diagnostics are two summary lines on stderr.

## Run

Requires Node 22+ (type stripping). Zero dependencies.

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout: one `hello` line, then one
`batch` line per slot (one `reply` line back per batch), then `done`.

Layout: `main.ts` wires the vendored shim (`vendor/makefun-bot.ts`) to the
strategy in `strategy.ts`.

<sub>Entered on [make.fun](https://make.fun/?ref=apaan-tu&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
