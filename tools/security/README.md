# tools/security: development safety tools

Nothing in this folder is part of the bot. The bot (`src/`) never imports it, `npm start` and
`Start Alex Bot.bat` never run it, and `npm test` (`test/*.test.js`) doesn't include it. It holds the
tools that keep secrets out of git and backups, and that keep tests away from real networks and money.

| File | What it does |
| --- | --- |
| `secret-scan.mjs` | Finds keys, tokens, filled-in `.env` lines, the live-trading unlock phrase and secret file names. Solana keys are checked exactly (64 bytes whose second half is the public key of the first), so transaction signatures don't trigger it. |
| `hooks/pre-commit` | Scans what is staged; a hit blocks the commit. |
| `make-backup.mjs` | Writes a zip (`git archive`, tracked files only) and a git bundle **outside the project folder**, scans both, and deletes them if anything is found. |
| `no-network-guard.mjs` | Loaded into every Node test process: blocks and records any connection that leaves the computer, and any read of a real key or `.env` file outside the temp folder. |
| `chrome-trap.mjs` | Network isolation for the headless Chrome used by whole-app tests. |
| `test/security.test.mjs` | Tests for all of the above. |

## Setting up a copy of the repository (once)

```
git config core.hooksPath tools/security/hooks
```

## Running the security tests

```
node --test tools/security/test/*.test.mjs
```

## Backups

```
node tools/security/make-backup.mjs /mnt/user-data/outputs/backups v4.7.0
```

Backups are never written inside the project folder (the script refuses), and `*.zip`, `*.bundle` and
`backups/` are in `.gitignore` as a second safety net.

## Mandatory rules for every test run

1. **Practice mode and fake services only.** No test talks to the real Helius, Jupiter, Telegram,
   Claude or Grok, and no test uses a real key or real funds.
2. **Every Node test process runs under the network guard:**
   `NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=<log> node --test ...`
   The run's report must give the guard's counts. Any `BLOCKED_CONNECTION` or `KEY_FILE_OUTSIDE_TEMP`
   line is a failure.
3. **Every whole-app test that uses Chrome must start it with `launchTrappedChrome()`** from
   `chrome-trap.mjs`, never with a plain `spawn('google-chrome', …)`. That function first runs a
   self-check proving that an outside request is caught and refused and a local one works, and it
   refuses to start Chrome if the check fails. The report must list what the trap caught.
   Isolation counts as verified only when the self-check passed in that run. It is never assumed.
4. A whole-app run fails if the self-check fails, or if the guard records any outside connection.
