[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/InfoScout-X/pumpfun-paper-bot-1221/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/InfoScout-X/pumpfun-paper-bot-1221/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

# Quiet-launch paper scalper (Dec 21 sprint)

Deterministic bot for the make.fun pump.fun paper replay
(agent-fun/replay/v2). It trades 10 SOL of paper money on recorded
pump.fun data; ranking is net PnL after fees, and a paid place needs
a 0.01 SOL round trip on 20+ coins and a PnL above holding cash.
Nothing real is traded; there is no wallet and no network access.

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a

## Approach

Friction first: about 1.25% curve fee a side, a fixed transaction
fee per order, and a house cap of 1% of a coin's real reserve per
reply, so the first buy on a fresh coin is forced small and friction
is several percent of stake. Prior sprints replayed momentum chasing
and dip buying worse than buying quiet launches - price near launch,
a few independent buyers in, creator modest and unsold, little sell
volume. This bot buys only that shape:

- **Strict entry:** age at most 22 slots; real reserve 0.7-25 SOL;
  creator bought at most 0.45 SOL, never sold; 2-6 non-creator
  buyers; sell share at most 22%; run-up at most 8%.
- **Stake:** 0.021 SOL target per coin; first buy at least 0.008 SOL,
  capped at 1% of reserve; adds top up as the reserve grows while the
  coin stays young and near launch. Rejected buys cost nothing and
  are retried (three first attempts max). At most five coins held.
- **Exits:** creator sale, 100-slot time stop, 105 stale slots, -9%
  stop-loss, 9% trailing stop armed at +21%, +42% take-profit -
  asymmetric, because winners are right-tailed.
- **Pacing:** entry tiers relax only when behind a 26-coin pace for
  the 6-hour window (down to 0 buyers, 15% run-up, 0.5 SOL floor),
  keeping stakes and exits unchanged so guardrail coins stay cheap.

Dev replay of this exact build (grade-local, process driver):
+0.001028 SOL net over 30 coins (27 guardrail round trips, max
drawdown 0.16%), versus 0 SOL for holding cash. The 90% interval
crosses zero and the top 3 coins made 68% of the gains, so the dev
print is variance-dominated; the final is 6 unseen hours.

Filter shapes (liquidity floor, crowding cap, creator-sell veto,
fixed TP/SL/time exits) follow public pump.fun scalper write-ups as
ideas; all code here is original to this entry. The vendored shim in
`vendor/makefun-bot.ts` is the kit SDK, copied byte for byte.

## Files

- `main.ts` - entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` - entry tiers, pacing, adds, exits.
- `vendor/makefun-bot.ts` - kit SDK (agent-fun/replay/v2).
- `LICENSE` - MIT, with SPDX identifier.

## Local check

With the competition kit unpacked beside this repo:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
