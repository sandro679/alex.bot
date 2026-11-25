# Changes since v4.7.0

Development record. Every entry is practice-mode and fake-service work. Nothing here enables live
trading or changes the trading strategy, signing, wallet or execution code.

## Telegram command safety (R1–R3), before Step 1

The problem: Telegram keeps a message until the bot next asks for messages, and v4.7.0 remembers
what it has handled only in memory. After a crash, the restarted bot can run a typed command again
(R1). A repeated `/sell 1` sells the next coin in the list (R2). A repeated `/resume` can undo a later
Pause tap (R3). Plan: a command log in `state.json`, in stages A–F, each reviewed before the next.

### Stage A: tests only (no `src/` changes)

- `test/fakeworld.js`: the fake Telegram follows the real confirmation rule (a request for messages
  from number N deletes everything below N; the rest is delivered again). Also: `limit`, a record of
  the requests, `say`/`tap` return the update (`say` can backdate it), `unconfirmed(u)`, and a hook for
  crash tests. All 115 existing tests pass with it.
- `test/telegram-replay.test.js`: the replay tests from the investigation, moved into the repository.
- `test/crashkit.js` + `test/crashkit-child.mjs`: run the app in a separate process and kill it hard
  (or stop it like closing the window) at a chosen moment, just before the fake answers a chosen
  Telegram or Jupiter request. A child stops by itself if the test process disappears.
- `test/telegram-crash.test.js`: crash, replay and conflicting-command tests.
- Tests for behaviour that later stages add are marked `todo` with their stage. They run and report,
  but don't fail `npm test` until their stage removes the mark. In Stage A, all 17 fail against
  v4.7.0 for the expected reason. One more finding came out of them: v4.7.0 saves 150 ms after a
  command, and the bot asks for new messages sooner, so a hard kill at that moment loses the
  command's result (e.g. a `/pause`) and then runs the command again.
- `test/long/grand47.mjs`, two fixes needed by the stricter fake:
  - "Bot caught up with Telegram" now means "Telegram holds no unconfirmed messages". It used to
    read the last message from the fake's list, which now empties once messages are confirmed.
  - An exception that escapes the test script now ends the run as a failure (exit code 1). It used
    to leave the run hanging.

### Stage B: command log and duplicate skipping (`src/` changes)

- `src/telegram.js`: a command log in `state.json` (`telegram.handled`, `telegram.open`).
  - **Duplicates:** an update is skipped only if its update number **and** its identity (chat +
    message for a typed message, the tap's own id for a tap) are already in the log. There is no
    "below the last number" rule, so a genuinely new message is accepted even when Telegram's
    numbers restart lower. Entries are kept for 24 hours (at most 500).
  - **Before a command runs:** "in progress" is saved to disk at once. If that save fails, a command
    that only shows something still runs; anything else is refused with a message ("I couldn't save
    to disk, so I didn't run … Nothing was done.").
  - **After it runs:** it is marked handled and saved at once, in the same write as what the command
    changed, before the bot asks Telegram for more messages.
  - **After a restart:** a command that was interrupted is not run again automatically, unless it
    only shows something (then Telegram's re-delivery shows it again). You get a message: "I
    restarted while I was running … It may or may not have finished, so I didn't do it again."
  - The text of messages to the AI is never stored, only the word "text".
- `src/commands.js`: `riskOf()` says whether a command only shows something ('view') or not
  ('action'). No command was changed.
- `src/store.js`: an empty `telegram` default (an old `state.json` loads with an empty log).
- `src/index.js`: gives the Telegram part the command log and `riskOf`.
- Moved from Stage C into Stage B, because Stage B's requirements need them: the "in progress"
  record, the refusal when it can't be saved, and not re-running interrupted commands. Stage C still
  adds `/sell` bound to the coin address and messages naming the coin.
- Compatibility: v4.7.0 state files load with an empty log; v4.7.0 reads new state files normally
  and keeps the log when it saves (tested against an exact copy of v4.7.0's `store.js` in
  `test/fixtures/store-v4.7.0.js`).
- Tests: `test/command-log.test.js` (10 new); R1, R2, R3, the batch, save-failure and AI tests are no
  longer pending; new crash tests for an interrupted `/sell 1`, `/status` and tap, a view when saves
  fail, and the disk breaking in the middle of `/sell 1`. The crash kit's disk fault now starts when
  the message arrives (`failSavesFrom`) or once the command is running (`failSavesDuring`).
- Unchanged: trading, the wallet, signing, Jupiter, the AI files, the dashboard, settings and limits.
- Known, not changed here: a disk error in the bot's own background saves still stops the bot, as
  in v4.7.0. After the restart the interrupted command is not run again (tested). Saves are Stage E.

### Long test: Chrome is always closed

- `test/long/grand47.mjs` closes its Chrome however the run ends, failures included.
- Why: the 6-minute run after Stage A produced 441 buys instead of 548–566. The same code on a
  clean machine produced 548, and its event-loop delay was at most 53 ms against 1,367 ms in the
  441 run. So the machine was busy during that run; the stricter fake was not the cause. The
  likely cause, not provable because the machine restarted in between: Chrome left running by two
  earlier failed runs.
