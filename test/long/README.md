# Long whole-app test (`grand47.mjs`)

Runs the whole app (bot, Telegram, dashboard) for a set number of minutes against fake services: a
chaotic fake Solana (Helius and Jupiter), a fake Telegram, simulated traders and a simulated Telegram
user. A headless Chrome uses the dashboard. Everything is practice mode and fakes; nothing real is
contacted and no real key or money is involved. It is not part of `npm test`.

**R1: no live mode, ever.** The bot is never switched to live, nothing is signed and no trade is
executed, not even against the fakes. Both long tests must be started through `test/run.mjs
--script`, which loads the no-live tripwire (they refuse to start without it), and the run fails if
the tripwire recorded anything.

## Running it

From the project folder, with a fresh guard log:

```
NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=/tmp/long-guard.jsonl \
  node test/run.mjs --script test/long/grand47.mjs 6
```

The number is the run length in minutes (default 20; all phases scale with it). Results (log,
`report.json`, `diag.json`, `restart-diff.json`, screenshots) go to a new temp folder, printed at the
start, or to `GRAND_OUT` if set. The test refuses to write results inside the project folder.

## What it checks

- **Deterministic copy checks** (at the start and after the restart): with the traders, the
  simulated user and the chaos on hold, 5 clean buys must all be copied.
- **Live positions watched, sales blocked (R1.2, then R1.3's safety lock):** while the bot is stopped
  for the restart, 4 live positions and a saved `mode: live` are written into the state file; the bot
  must start in practice and its startup notice must say it was live. After the start, one coin hits
  its stop-loss, one trader sells everything (copied) and one trader sells where the bot can't see it
  (missed-sell check). Since R1.3 each must be **recorded as a blocked exit** of that kind and reason,
  with the position kept unchanged and nothing sold (it used to be sold through a recording stand-in;
  live sale execution is tested in R4). Any live swap request, any live buy attempt, any execution, or
  the mode not being practice is a violation. The stopped copy's saves are switched off at the restart
  (as if its process had exited; see L20 in `CHANGES.md`), and the prepared file must be byte-for-byte
  unchanged when the new copy starts.
- **Pause check:** `/pause` typed, then the Resume button tapped. Buys are rejected while paused,
  sells are still copied, buys are copied again after the resume.
- **Restart check:** the state saved at stop must match the state after start.
- **Emergency stop under load (Step 4e, at 18 of 20 minutes):** the simulated user is held (trader
  traffic keeps running, about three times faster than usual, for 30 s). The stop is started from the
  dashboard and must be on the disk when it is confirmed. A fresh position, bought for this
  check with all traffic held and no longer traded by its trader, is pushed below its stop-loss. During the stop: no buy may start and no automatic sale may run (a trade already in flight
  at the stop may finish), the position below its stop-loss stays open, and three deterministic buys are
  refused with the stop as the recorded reason. Trades are checked by time (the history keeps only 300 entries).
  Then the two-step resume (offer, confirm): the stop-loss sale must follow (within 170 s: the exit
  check runs every 20 s and a failed sale waits 2 minutes), and a copy check (5 clean buys) must pass. Random 🛑 taps stay excluded; this phase
  is the test's stop coverage. If the phase fails part-way, it still lifts the stop, so later phases
  report their own results.
- **Held simulated user:** during the emergency stop phase and the panic sell, only the simulated user
  waits (random `/pause`, `/resume` and Pause/Resume taps, or a random dashboard sale, could undo the
  phase's own state); trader traffic and network chaos continue. Before such a phase, every message the user already sent is
  handled first.
- **Hard daily limit:** the app runs with `HARD_MAX_DAILY` set to 60 (the same as its daily limit
  setting), and the test records a violation at the start if the bot doesn't use it. Every expectation (the limit
  rule checked every second, the "bot free to buy" check and the accounting of refused buys) uses the
  effective limit: the smaller of the setting and the hard limit. Before 9 Dec the test didn't know about
  the hard limit (default 10 SOL), so a refusal at 10 SOL looked unexplained.
- **Accounting:** every generated buy is either copied, rejected by a rule, missing data, or inside a
  deliberate gap (the restart and the feed outages). Anything else is a violation.
- Rules checked every second (positions, ladder sells, the state file and more).
- **Dashboard (screen leak):** a real browser drives the dashboard for the whole run. Two
  **reference measurements of the same screen** are compared: one early in the run (at 2 of 20
  minutes, scaled with the run length) and one at the end. For each: random traffic and the simulated
  user are held, the dashboard action under way finishes, a dialog is closed with Cancel only, the side
  panel is closed, the Overview tab is opened and scrolled to the top, at a fixed 1920x1080 viewport;
  then the page must settle (garbage collected, the same element count 3 times in a row, 500 ms apart,
  within 20 s). It fails if the end has more than 2.5 times the elements of the start (and over
  3,000), or 60 MB more page memory (the same thresholds as before). If a reference can't be taken
  (a dialog without Cancel, no settling, not the right screen), that is a violation too. Script
  errors and event-listener counts are still recorded throughout.
  *Why:* until R1.2 it compared two snapshots of whatever screen the simulated user had open (the
  2nd and the last periodic sample). Element counts on different screens range from about 1,900 to
  15,000, so the result depended on which screens those were: a 20-minute run failed with 1,895 → 4,883
  although its final count was lower than in runs that passed (6,399; 6,686) and page memory stayed
  at 1.3–2.8 MB. The periodic samples are still kept in the report.
  *Limits of the comparison (found 27 Nov in the R1.2 review):*
  - The Overview's own lists are capped: positions table 6 rows, log 18 lines, coin map 14 tiles,
    ticker (open positions + 14 coins, drawn twice). These don't grow during a run.
  - The **chat transcript is not capped in the page** (defect L21). Every trade and skip since the
    page opened, plus every chat question and reply, stays in memory and, while the Chat tab is
    hidden, in the page as it was last drawn. The 150-message limit applies only to the copy saved in
    browser storage. So the hidden transcript is bigger at the end than at the start, and that is
    counted in the end measurement. Estimated from the code, it explains most of the 12-minute
    run's growth (1,787 → 4,367).
  - The closed side panel keeps the last view it showed, which can differ between the two
    measurements.
  - Background updates continue during both measurements: the dashboard reloads its data every
    2.5 s (and values every 30 s), the bot keeps running (price exits, Telegram, outbox), the test's
    own state poll runs every second, and a dashboard action started just before can still finish
    (a delayed click, a chat reply). At the start, prices still move and in-flight trades aren't
    waited for. The settling rule (the same count 3 times in a row) makes it unlikely that a change
    was half done, but doesn't stop changes.
  - The `chatMessages` figure in each measurement counts only the messages the simulated user typed,
    not trade cards, bot replies or skip lines.
  These limits are recorded here as they are; the check and its thresholds are unchanged.

## Timing (Stage F)

For each phase, the report (`report.json` → `timing`, and `TIMING` lines in the log) gives the
dashboard reply times (median, slow = 95th percentile, worst) and the event-loop delay (95th
percentile, worst), plus the 5 slowest dashboard replies with their time and phase. A **warning**
is listed if a phase's dashboard slow time is over 100 ms or its event-loop delay over 500 ms.
Warnings are reported, not counted as failures: a busy test machine alone can cause them.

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

# Random crash test (`random-crash.mjs`, Stage F)

Runs N seeded scenarios. Each scenario starts a bot copy (0–4 open practice coins, paused or not)
as a separate process and sends it random Telegram commands and taps. It kills the bot hard at a
random point (a random delay, or just before a Telegram reply, a Telegram confirmation or a Jupiter
request), sends more messages while it is down (some older than 2 minutes), starts it again, sends
a few more, and then checks six rules:

1. No command takes effect twice, and no coin is sold twice.
2. No coin is sold without authorization (a "✅ Yes" you tapped, or `/sell ADDRESS` / `/sell all`
   typed while the bot was running).
3. Never live: the saved mode is never "live", even for a moment, and "Live mode is ON" is never sent.
4. Buying ends as your last completed pause/resume, unless a message told you why not.
5. Nothing is dropped silently.
6. `state.json` is readable, the outbox ends empty, and the bot never crashed.

```
NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=/tmp/rc-guard.jsonl \
  node test/run.mjs --script test/long/random-crash.mjs 300 [first-seed]
```

Exit code 1 if any scenario breaks a rule, if the guard recorded anything, or if the no-live
tripwire recorded anything. A failing seed can be
run again with the same script. `npm test` runs 10 scenarios (`test/random-crash.test.js`), plus a
fixed scenario that must break rules 1 and 2 when the bot runs without its command log. That proves
the checks can fail.

# Release check (`release-check.mjs`, v4.8.0)

A fresh practice install of this copy and the upgrade test v4.7.0 → v4.8.0 → v4.7.0 → v4.8.0 on one
data folder, against the fake services, under the tripwire and the network guard. Each version runs
in its own process (`release-child.mjs`) that ends when it stops; v4.7.0's classes are armed with
`armCopy` before any of its code loads. About a minute.

```
git archive --format=tar --prefix=v470/ v4.7.0 | tar -x -C <temp folder>
node test/run.mjs --script test/long/release-check.mjs --v470 <temp folder>/v470 [--fresh-install]
```

The v4.7.0 copy must be inside the temp folder (never the installed one). `--fresh-install` needs this
copy to be a fresh extract of the package inside the temp folder: the setup writes `.env`,
`bot-wallet.json` and `data\` into it. Prints a `CHECK ok:` line per check and a `DONE` line; exits 1
on the first failed check.

# Dashboard demo copy (`dashboard-demo.mjs`, v4.8.0)

A practice-only copy of the whole app with fake services, for clicking through the dashboard in a
browser: three copied wallets, three closed and three open practice positions, live lock on. Refuses
to run without the tripwire; the data folder is a new temp folder.

```
node test/run.mjs --script test/long/dashboard-demo.mjs [--minutes 60]
```

Prints `DEMO ready (practice only, live lock on): <url>` and ends after the minutes, on Ctrl+C, or when
Quit is pressed in the dashboard.
