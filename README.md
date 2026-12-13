# Harborlight Crowd Banker

![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/basecil/pump-fun-6h-free-replay-dec13/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/basecil/pump-fun-6h-free-replay-dec13/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

A deterministic paper-trading bot for the `pumpfun-replay` harness. It
enters only mature bonding curves (39-85 SOL real reserve) showing a
fast crowd push — price up 35-65% over the last 8 trades with broad
non-creator buying and real net inflow — pyramids into re-confirmed
strength, and banks runners by selling half at +40% behind a 14%
trailing stop. Cheap probes on liquid curves guarantee the 20-coin round-trip
guardrail. No clock, no randomness, no network: every decision comes
from the replay batch, its slot, and curve state.

Run: `node main.ts` under the make.fun replay harness
(`vendor/makefun-bot.ts` is the kit's bot shim).
