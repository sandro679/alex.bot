# History of the long test

These are byte-for-byte copies of the earlier versions and run logs, kept as a record. They are
not meant to be run from here: they use the absolute paths of the workspace they were written in.
The runnable version is `../grand47.mjs`.

## Versions

| File | What it is |
| --- | --- |
| `grand47.v0-before-trap.mjs` | The original 20-minute test, before Chrome was put behind the network trap. |
| `grand47.v1-trap.mjs` | The same test with Chrome started through `launchTrappedChrome()`. Its liveness checks failed: the simulated user paused the bot, and the fake Telegram replayed old updates. |
| `grand47.diag.mjs` | Diagnostics-only version used to find out why no buys were copied (bot log capture, per-buy classification, browser network tracking). |
| `grand47.v2-scratch.mjs` | Fix 2, final version (after the two harness fixes), exactly as it ran in the workspace. The earlier v2 that produced `v2-6` and `fault-*` was edited in place, so it is not kept as a separate file. It has: hold during checks, deterministic copy checks, separate pause check, restart comparison, accounting of every buy. `../grand47.mjs` is this file with relative paths, results written outside the project, and the guard rules enforced. |

## Runs (`runs/`)

`*.out` is the test's console output; `*.guard.jsonl` is the network guard's record for the same
run (only a `summary` line means no outside connection and no real key read).

| Run | Version | Result |
| --- | --- | --- |
| `grand-guarded`, `grand05`, `grand05b`, `grand12` | v1 | Liveness failures ("no buys were copied during …"), explained by the diagnostic runs |
| `grand6-guarded` | v1 | 0 violations (the failures above were intermittent) |
| `diag1`, `diag-6`, `diag-12` (+ `.json`) | diag | Same liveness failures, with the data that found the causes: the bot was paused by the simulated user; old Telegram updates were replayed |
| `v2-6` | v2, before the two harness fixes | 0 violations |
| `fault-*` | v2 with `GRAND_FAULT`, before the harness fixes | Each fault caught, plus extra violations that exposed two harness bugs: the cleanup resumed wallets before selling (a wallet auto-paused again), and the restart check compared snapshots taken at different moments |
| `v2b-6`, `v2b-12` | v2 after the fixes | 0 violations; every buy accounted for |
| `fault2-*` | v2 after the fixes, with `GRAND_FAULT` | Each injected fault caught exactly once, and nothing else |
