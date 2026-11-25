# tools/windows: running the tests on a Windows PC

Nothing in this folder is part of the bot.

Double-click **`Run tests.bat`** (or run `node tools/windows/run-tests.mjs` from the Alex Bot
folder). In about 5–10 minutes it runs:

1. every bot test (the same as `npm test`);
2. 30 random crash scenarios (`test/long/random-crash.mjs`, seeds 1001–1030);
3. the security tests.

All of it uses practice mode and fake services on this computer; the tests make their own fake keys
and settings in temporary folders. The network guard is loaded into every test process, and its
record is part of the summary. The summary is printed and saved to `test-results.txt` here (in
`.gitignore`); it contains no file paths or user names.

**Skipped security tests** are listed with their reason:
- "not available on this computer: git" (or unzip, or "a git copy of the project"): the check needs
  it and it isn't there. A zip of the project is not a git copy, so the git checks are skipped there.
- "Linux-specific": the Chrome network trap is written for Linux.

On Linux nothing is ever skipped: a missing tool is a failure.

Run it from a **separate copy** of the project (e.g. the test zip), not from the folder your real
Alex Bot runs from.
