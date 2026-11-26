// Runs Alex Bot's tests with the no-live tripwire (test/no-live-tripwire.mjs) loaded into every
// process, on Windows and Linux. `npm test` runs this.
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// 1. The ledger.
const ledger = path.join(os.tmpdir(), `alexbot-tripwire-${process.pid}-${Date.now()}.jsonl`);
try {
  fs.writeFileSync(ledger, `${JSON.stringify({ kind: 'sentinel', at: Date.now() })}\n`, { flag: 'wx' });
  if (!fs.readFileSync(ledger, 'utf8').includes('"sentinel"')) throw new Error('read-back did not match');
} catch (e) {
  console.error(`TRIPWIRE FAILED: could not create the ledger file (${e.message})`);
  process.exit(3);
}

// 2. The run.
const importFlag = `--import=${pathToFileURL(TRIPWIRE).href}`;
const env = { ...process.env, ALEX_TRIPWIRE_LEDGER: ledger, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} ${importFlag}`.trim() };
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

if (problems.length) {
  console.error(`\nTRIPWIRE FAILED: ${hits.length} forbidden call(s), ${loaded.size} process(es) checked. Ledger kept: ${ledger}`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(r.status || 3);
}
console.log(`\nTRIPWIRE OK: ${loaded.size} processes checked, 0 forbidden calls (no live mode, no signing, no execution).`);
fs.rmSync(ledger, { force: true });
process.exit(r.status ?? 1);
