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
