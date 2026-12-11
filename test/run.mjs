// Runs Alex Bot's tests with the no-live tripwire (test/no-live-tripwire.mjs) AND the network guard
// (tools/security/no-network-guard.mjs, Step 5) loaded into every process, on Windows and Linux.
// `npm test` runs this.
//
//   node test/run.mjs                         all test/*.test.js
//   node test/run.mjs [--test-flags] FILES    those files (simple globs like dir/*.test.mjs work)
//   node test/run.mjs --script FILE [ARGS]    one script (the long tests), same protection
//
// 1. Creates a ledger file and checks it can be written and read back (otherwise: fail).
// 2. Starts node with --import=<tripwire> AND NODE_OPTIONS=--import=<tripwire>, so the test runner,
//    every test file and every child process load it before any test code runs. NODE_OPTIONS that
//    were already set (for example the network guard) are kept.
// 3. After the run, reads the ledger. The run FAILS if the ledger can't be read, if any line is not
//    valid, if any forbidden call was recorded (even when the test itself passed), or if fewer
//    processes reported the tripwire loaded than there were test files.
//
// Network guard (Step 5):
// 0. Before anything runs, the guard's self-test (test/guard-selftest.mjs): a probe process with a
//    spy under the guard tries every kind of outside connection and two key-file reads. The run
//    refuses to start unless the guard stopped and recorded all of them, the spy saw none (so nothing
//    could leave the computer), and a local connection still worked.
// 4. After the run, reads the guard's log. The run FAILS if it can't be read, if any line is not
//    valid, if any outside connection was blocked or a bot-wallet.json / .env file outside the temp
//    folder was opened (even when the test itself passed), or if fewer processes reported the guard
//    than there were test files. If GUARD_LOG was already set by an outer tool, the records are also
//    added to that file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guardSelfTest, GUARD, withoutProxy } from './guard-selftest.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const TRIPWIRE = path.join(ROOT, 'test', 'no-live-tripwire.mjs');

function expand(arg) {
  if (!arg.includes('*')) return [arg];
  const dir = path.dirname(arg);
  const re = new RegExp(`^${path.basename(arg).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return fs
    .readdirSync(path.resolve(ROOT, dir))
    .filter((f) => re.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

const args = process.argv.slice(2);
const script = args[0] === '--script';
let cmd;
let expected;
if (script) {
  if (!args[1]) {
    console.error('usage: node test/run.mjs --script FILE [ARGS]');
    process.exit(2);
  }
  cmd = args.slice(1);
  expected = 1;
} else {
  const flags = args.filter((a) => a.startsWith('--'));
  const given = args.filter((a) => !a.startsWith('--'));
  const files = (given.length ? given : ['test/*.test.js']).flatMap(expand);
  if (!files.length) {
    console.error('TRIPWIRE: no test files found');
    process.exit(2);
  }
  cmd = ['--test', ...flags, ...files];
  expected = files.length; // each test file runs in its own process (the runner itself runs no test code)
}

// 0. The guard's self-test. A proxy option would route requests through a local proxy that the guard
// counts as local, so it is refused (the proxy variables are removed for the tests and the probe).
if (/--use-env-proxy/.test(process.env.NODE_OPTIONS ?? '')) {
  console.error('GUARD SELF-TEST FAILED: NODE_OPTIONS has --use-env-proxy, which would send requests through a proxy; no test was run.');
  process.exit(4);
}
const self = guardSelfTest();
if (!self.ok) {
  console.error('GUARD SELF-TEST FAILED: the network guard is not working, so no test was run.');
  for (const p of self.problems) console.error(`  - ${p}`);
  process.exit(4);
}

// 1. The ledger.
const ledger = path.join(os.tmpdir(), `alexbot-tripwire-${process.pid}-${Date.now()}.jsonl`);
try {
  fs.writeFileSync(ledger, `${JSON.stringify({ kind: 'sentinel', at: Date.now() })}\n`, { flag: 'wx' });
  if (!fs.readFileSync(ledger, 'utf8').includes('"sentinel"')) throw new Error('read-back did not match');
} catch (e) {
  console.error(`TRIPWIRE FAILED: could not create the ledger file (${e.message})`);
  process.exit(3);
}

// The guard's log for this run (its own file, so only this run's records are checked).
const outerGuardLog = process.env.GUARD_LOG || null;
const guardLog = path.join(os.tmpdir(), `alexbot-guard-${process.pid}-${Date.now()}.jsonl`);
try {
  fs.writeFileSync(guardLog, '', { flag: 'wx' });
} catch (e) {
  console.error(`GUARD FAILED: could not create the guard log (${e.message})`);
  process.exit(4);
}

// 2. The run.
const importFlag = `--import=${pathToFileURL(TRIPWIRE).href}`;
const guardFlag = `--import=${pathToFileURL(GUARD).href}`;
const outerOptions = process.env.NODE_OPTIONS ?? '';
const withGuard = outerOptions.includes(pathToFileURL(GUARD).href) ? outerOptions : `${outerOptions} ${guardFlag}`;
const env = { ...withoutProxy(process.env), ALEX_TRIPWIRE_LEDGER: ledger, GUARD_LOG: guardLog, NODE_OPTIONS: `${withGuard} ${importFlag}`.trim() };
const r = spawnSync(process.execPath, [importFlag, ...cmd], { cwd: ROOT, env, stdio: 'inherit' });

// 3. The check.
const problems = [];
let records = [];
try {
  records = fs
    .readFileSync(ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        problems.push(`ledger line ${i + 1} is not valid`);
        return null;
      }
    })
    .filter(Boolean);
} catch (e) {
  problems.push(`could not read the ledger (${e.message})`);
}
if (!records.some((x) => x.kind === 'sentinel')) problems.push('the ledger lost its first line');
const hits = records.filter((x) => x.kind === 'hit');
const unknown = records.filter((x) => !['sentinel', 'loaded', 'hit'].includes(x.kind));
const loaded = new Set(records.filter((x) => x.kind === 'loaded').map((x) => x.pid));
if (unknown.length) problems.push(`${unknown.length} unexpected ledger record(s)`);
if (loaded.size < expected) problems.push(`only ${loaded.size} process(es) reported the tripwire loaded, expected at least ${expected}`);
for (const h of hits) problems.push(`forbidden call: ${h.what} (in ${path.basename(h.script || '?')}) at ${h.stack}`);

// 4. The guard's log.
const guardProblems = [];
let guardRecords = [];
let guardText = '';
try {
  guardText = fs.readFileSync(guardLog, 'utf8');
  guardRecords = guardText
    .split('\n')
    .filter(Boolean)
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        guardProblems.push(`guard log line ${i + 1} is not valid`);
        return null;
      }
    })
    .filter(Boolean);
} catch (e) {
  guardProblems.push(`could not read the guard log (${e.message})`);
}
if (outerGuardLog && guardText) {
  try {
    fs.appendFileSync(outerGuardLog, guardText);
  } catch (e) {
    guardProblems.push(`could not add the records to GUARD_LOG (${e.message})`);
  }
}
const KNOWN = ['summary', 'BLOCKED_CONNECTION', 'KEY_FILE_OUTSIDE_TEMP', 'ENV_FILE_OUTSIDE_TEMP'];
const summaries = guardRecords.filter((x) => x.kind === 'summary');
const guarded = new Set(summaries.map((x) => x.pid));
const blockedRecs = guardRecords.filter((x) => x.kind === 'BLOCKED_CONNECTION');
const fileRecs = guardRecords.filter((x) => x.kind === 'KEY_FILE_OUTSIDE_TEMP' || x.kind === 'ENV_FILE_OUTSIDE_TEMP');
const odd = guardRecords.filter((x) => !KNOWN.includes(x.kind));
if (odd.length) guardProblems.push(`${odd.length} unexpected guard record(s)`);
if (guarded.size < expected) guardProblems.push(`only ${guarded.size} process(es) reported the guard, expected at least ${expected}`);
for (const b of blockedRecs) guardProblems.push(`outside connection blocked: ${b.host}:${b.port} (process ${b.pid})`);
for (const f of fileRecs) guardProblems.push(`${f.kind === 'KEY_FILE_OUTSIDE_TEMP' ? 'bot-wallet.json' : '.env'} opened outside the temp folder: ${f.path} (process ${f.pid})`);
const localCount = summaries.reduce((a, x) => a + (x.local ?? 0), 0);

if (problems.length) {
  console.error(`\nTRIPWIRE FAILED: ${hits.length} forbidden call(s), ${loaded.size} process(es) checked. Ledger kept: ${ledger}`);
  for (const p of problems) console.error(`  - ${p}`);
}
if (guardProblems.length) {
  console.error(`\nGUARD FAILED: ${blockedRecs.length} blocked outside connection(s), ${fileRecs.length} key or .env file(s) opened outside temp, ${guarded.size} process(es) guarded. Guard log kept: ${guardLog}`);
  for (const p of guardProblems) console.error(`  - ${p}`);
}
if (problems.length || guardProblems.length) process.exit(r.status || 3);
console.log(`\nTRIPWIRE OK: ${loaded.size} processes checked, 0 forbidden calls (no live mode, no signing, no execution).`);
console.log(`GUARD OK: ${guarded.size} processes guarded, ${localCount} local connections, 0 blocked outside, 0 key or .env files opened outside temp (self-test passed).`);
fs.rmSync(ledger, { force: true });
fs.rmSync(guardLog, { force: true });
process.exit(r.status ?? 1);
