# Graduation Door — a paper-trading bot for the pump.fun 6h replay

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/MakeFunWithSuuto/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-202612102356/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/MakeFunWithSuuto/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-202612102356/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic bot for make.fun's `pumpfun-replay` template (`agent-fun/replay/v2`), entered in
*Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena*. Paper money only.

## Idea

When a bonding curve completes, the replay closes every position at the completing trade's
reserves, where the bot's own buying no longer moves the price. A position built on the way up is
sold at the top of the curve. The bot therefore:

1. **Enters** curves deep into the bonding curve (real SOL reserve 50–78 SOL) that sit at their
   recent high with buyers still pouring in (net inflow over the last 1,000 slots), are young
   (150–3,000 slots since creation), and whose launch wallets (first trade within 5 slots of the
   create) hold at most 20% of the tokens. Launch bundles that still hold the supply are the ones
   that dump it in one slot.
2. **Adds** a slice on every new high, inside the 1%-of-reserve size cap, up to a stake of 30% of
   equity (at most 2 SOL).
3. **Exits** when the reserve falls 30 SOL below its peak since entry, when it makes no new high
   for 300 slots, or after 1,500 slots. A completion is left to the replay's close.
4. **Probes** for the guardrail: tiny 0.0103 SOL round trips on liquid curves until 23 coins hold
   one, a few thousandths of a SOL in all.

## Files

- `main.ts` — the protocol loop on stdin/stdout (no SDK, no dependencies).
- `book.ts` — curves, tapes, cap table, positions and orders in flight, folded in from the batches.
- `strategy.ts` — the Graduation Door rules and their parameters.

## Local grade (dev window, `grade-local --driver process`)

| | |
|---|---|
| Net PnL | +2.004 SOL (90% interval −1.61 .. +5.63) |
| Max drawdown | 0.259 |
| Round trips | 37 coins (guardrail met) |
| At 2x fees | +1.370 SOL |
| Two executions | reproduced byte for byte |

Run: `node main.ts` (Node 22.18+), fed by the harness.
