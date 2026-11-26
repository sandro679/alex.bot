// Runs Alex Bot's tests on this computer (made for a Windows PC with any Node version), under the
// network guard, and writes a summary you can send. Not part of the bot.
//
//   node tools/windows/run-tests.mjs        (or double-click "Run tests.bat" in this folder)
//
// What it runs: every bot test (npm test), 30 random crash scenarios, and the security tests.
// Everything uses practice mode and fake services on this computer only; the tests make their own
// fake keys and settings in temporary folders. Your real Alex Bot folder, keys and .env are not
// used. The network guard is loaded into every test process: a connection that leaves the computer
// is blocked and recorded. Every run also goes through test/run.mjs, which loads the no-live
// tripwire into every test process: no test may switch to live mode, sign anything or execute a
// trade, and a run where that was tried fails. The summary has no file paths or user names.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OUT = path.join(ROOT, 'tools', 'windows', 'test-results.txt');
const guardLog = path.join(os.tmpdir(), `alexbot-guard-${process.pid}-${Date.now()}.jsonl`);
const env = { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(path.join(ROOT, 'tools', 'security', 'no-network-guard.mjs')).href}`, GUARD_LOG: guardLog };
const scrub = (s) => String(s).split(ROOT).join('<folder>').split(os.homedir()).join('<home>');
const lines = [];
const say = (s = '') => {
  lines.push(scrub(s));
  console.log(scrub(s));
};

/** Runs node with args in the project folder; for --test runs, reads the TAP summary. */
function run(label, args) {
  console.log(`\n… ${label} (this can take a few minutes)`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 28 });
  const out = `${r.stdout ?? ''}`;
  const num = (k) => Number(out.match(new RegExp(`^# ${k} (\\d+)`, 'm'))?.[1] ?? NaN);
  const failures = [];
  const skips = [];
  const outLines = out.split('\n');
  for (let i = 0; i < outLines.length; i++) {
    const l = outLines[i];
    const skip = l.match(/^ok \d+ - (.*) # SKIP (.*)$/);
    if (skip) skips.push(`${skip[1]} → ${skip[2]}`);
    const bad = l.match(/^not ok \d+ - (.*)$/);
    if (bad && !/# TODO/.test(l)) {
      const detail = [];
      for (let j = i + 1; j < outLines.length && !/^(ok|not ok) \d+ /.test(outLines[j]) && detail.length < 6; j++) {
        if (/error:|expected:|actual:|^\s{4}\S/.test(outLines[j]) && !/^\s+at /.test(outLines[j])) detail.push(outLines[j].trim());
      }
      failures.push(`${bad[1]}${detail.length ? `\n      ${detail.join('\n      ')}` : ''}`);
    }
  }
  return { label, code: r.status, secs: Math.round((Date.now() - t0) / 1000), tests: num('tests'), pass: num('pass'), fail: num('fail'), skipped: num('skipped'), todo: num('todo'), cancelled: num('cancelled'), failures, skips, out, err: `${r.stderr ?? ''}` };
}

say('Alex Bot: test run on this computer');
say(`System: ${os.platform()} ${os.release()} · ${os.arch()} · ${os.cpus()[0]?.model ?? 'unknown processor'} · ${os.cpus().length} cores · Node ${process.versions.node}`);
say(`Started: ${new Date().toISOString()}`);

const results = [];
const RUN = path.join('test', 'run.mjs');
results.push(run('Bot tests (npm test)', [RUN, '--test-reporter=tap', 'test/*.test.js']));
const rc = run('Random crash scenarios (30)', [RUN, '--script', path.join('test', 'long', 'random-crash.mjs'), '30', '1001']);
results.push(rc);
results.push(run('Security tests', [RUN, '--test-reporter=tap', 'tools/security/test/*.test.mjs']));

say('');
for (const r of results) r.tripwire = `${r.out}\n${r.err}`.match(/^TRIPWIRE (OK|FAILED).*$/m)?.[0] ?? null;
for (const r of results) {
  if (r.label.startsWith('Random')) {
    const done = r.out.match(/^DONE (.*)$/m)?.[1];
    say(`${r.label}: ${done ? done : `did not finish (exit ${r.code})`} · ${r.secs} s`);
    for (const l of r.out.split('\n').filter((x) => /BROKE/.test(x))) say(`  ${l.trim()}`);
  } else {
    say(`${r.label}: ${r.tests} tests · ${r.pass} pass · ${r.fail} fail · ${r.skipped} skipped · ${r.todo} pending · ${r.cancelled} cancelled · ${r.secs} s (exit ${r.code})`);
    for (const f of r.failures) say(`  FAIL: ${f}`);
    for (const k of r.skips) say(`  SKIPPED: ${k}`);
    if (Number.isNaN(r.tests)) say(`  (no test summary; last error output: ${r.err.trim().split('\n').slice(-5).join(' | ').slice(0, 600)})`);
  }
  say(`  ${r.tripwire ?? 'TRIPWIRE: no result (counts as a failure)'}`);
}

const guard = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const hits = guard.filter((g) => g.kind !== 'summary');
const sum = (k) => guard.filter((g) => g.kind === 'summary').reduce((n, g) => n + (g[k] ?? 0), 0);
say('');
say(`Network guard: ${guard.filter((g) => g.kind === 'summary').length} test processes watched · ${sum('local')} connections on this computer · ${sum('blocked')} blocked (outside) · ${hits.filter((h) => h.kind === 'KEY_FILE_OUTSIDE_TEMP').length} real key-file reads · ${hits.filter((h) => h.kind === 'ENV_FILE_OUTSIDE_TEMP').length} real .env reads`);
for (const h of hits.slice(0, 10)) say(`  GUARD: ${h.kind} ${h.host ?? ''}${h.port ? `:${h.port}` : ''}${h.path ? ' (a file outside the temp folder)' : ''}`);
fs.rmSync(guardLog, { force: true });

const ok = results.every((r) => r.code === 0 && /^TRIPWIRE OK/.test(r.tripwire ?? '')) && hits.length === 0;
say('');
say(ok ? 'RESULT: everything passed.' : 'RESULT: something failed or was blocked (see above).');
fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
console.log('\nThese results were also saved to tools\\windows\\test-results.txt (you can send that file).');
process.exit(ok ? 0 : 1);
