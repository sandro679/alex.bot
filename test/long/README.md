# Long whole-app test (`grand47.mjs`)

Runs the whole app (bot, Telegram, dashboard) for a set number of minutes against fake services: a
chaotic fake Solana (Helius and Jupiter), a fake Telegram, simulated traders and a simulated Telegram
user. A headless Chrome uses the dashboard. Everything is practice mode and fakes; nothing real is
contacted and no real key or money is involved. It is not part of `npm test`.

## Running it

From the project folder, with a fresh guard log:

```
NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=/tmp/long-guard.jsonl \
  node test/long/grand47.mjs 6
```

The number is the run length in minutes (default 20; all phases scale with it). Results (log,
`report.json`, `diag.json`, `restart-diff.json`, screenshots) go to a new temp folder, printed at the
start, or to `GRAND_OUT` if set. The test refuses to write results inside the project folder.

## What it checks

- **Deterministic copy checks** (at the start, after the restart and in the fake live phase): with
  the traders, the simulated user and the chaos on hold, 5 clean buys must all be copied (in the fake
  live phase also signed and sent).
- **Pause check:** `/pause` typed, then the Resume button tapped. Buys are rejected while paused,
  sells are still copied, buys are copied again after the resume.
- **Restart check:** the state saved at stop must match the state after start.
- **Accounting:** every generated buy is either copied, rejected by a rule, missing data, or inside a
  deliberate gap (the restart and the feed outages). Anything else is a violation.
- Rules checked every second (positions, ladder sells, the state file and more).

## When it fails

The run exits with code 1 if there is any violation, including any outside connection or real key
read recorded by the network guard. It exits with code 2, before doing anything, if it is not started
under the guard or if the results folder is inside the project. Chrome is started only through
`launchTrappedChrome()`; if the trap's self-check fails, Chrome is not started and the run fails.

## Proving the checks can fail

`GRAND_FAULT` injects one deliberate fault (never set it in normal runs):
`copycheck-paused`, `resume-ignored` or `silent-drop`. Each must be caught.

## History

`history/` keeps the earlier versions and the diagnostic runs, unchanged. See `history/README.md`.
