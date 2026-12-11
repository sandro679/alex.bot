// Step 5 (approved 11 Dec): the network guard inside `npm test`, with its self-test.
// The runner (test/run.mjs) loads the guard into every test process, checks its log after the run,
// and refuses to start when the guard's self-test fails. See claude/step5-guard-design.md.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { guardSelfTest, GUARD } from './guard-selftest.mjs';
import { ROOT } from '../src/config.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import './helpers.js';

const FX = path.join('test', 'fixtures', 'guard');
// The nested run's summary line: TAP ("# pass 1", Node 22 when not on a terminal) or spec ("ℹ pass 1", Node 26).
const PASS_1 = /^(?:#|ℹ) pass 1$/m;
const ANY_PASS = /^(?:#|ℹ) pass /m;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alexbot-guard-runner-'));

/** Runs test/run.mjs as `npm test` would, outside this run's own guard and tripwire. */
function runner(args, extraEnv = {}) {
  const env = { ...process.env, NODE_OPTIONS: '', ...extraEnv };
  delete env.GUARD_LOG;
  delete env.NODE_TEST_CONTEXT; // a nested 'node --test' would otherwise report to this run
  if (extraEnv.GUARD_LOG) env.GUARD_LOG = extraEnv.GUARD_LOG;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'run.mjs'), ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
  const out = `${r.stdout}\n${r.stderr}`;
  // a failing run keeps its ledger and guard log for inspection: these failures are on purpose
  for (const m of out.matchAll(/(?:Ledger|Guard log) kept: (\S+\.jsonl)/g)) fs.rmSync(m[1], { force: true });
  return { code: r.status, out };
}

test('G1: a clean run passes and reports the guard', () => {
  const r = runner([path.join(FX, 'clean.mjs')]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /TRIPWIRE OK/);
  assert.match(r.out, /GUARD OK: \d+ processes guarded, [1-9]\d* local connections, 0 blocked outside, 0 key or \.env files opened outside temp \(self-test passed\)/);
});

test('G2: a test that catches its own blocked connection still fails the run', () => {
  const r = runner([path.join(FX, 'outside-caught.mjs')]);
  assert.match(r.out, PASS_1, 'the test itself passed');
  assert.notEqual(r.code, 0);
  assert.match(r.out, /GUARD FAILED: 1 blocked outside connection/);
  assert.match(r.out, /outside connection blocked: 203\.0\.113\.9:9/);
  assert.doesNotMatch(r.out, /GUARD OK/);
});

test('G3: opening .env or bot-wallet.json outside the temp folder fails the run (sync and promise APIs)', () => {
  const env = runner([path.join(FX, 'env-outside.mjs')]);
  assert.notEqual(env.code, 0);
  assert.match(env.out, /\.env opened outside the temp folder/);
  const key = runner([path.join(FX, 'key-outside.mjs')]);
  assert.notEqual(key.code, 0);
  assert.match(key.out, /bot-wallet\.json opened outside the temp folder/);
});

test('G4: a --script run (the long tests) is guarded the same way', () => {
  const r = runner(['--script', path.join(FX, 'script-outside.mjs')]);
  assert.match(r.out, /script finished/);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /outside connection blocked: guard-fixture\.example:80/);
});

test('G5: an outer GUARD_LOG (Windows runner, long-test commands) also gets the records', () => {
  const dir = tmp();
  const outer = path.join(dir, 'outer.jsonl');
  const r = runner([path.join(FX, 'outside-caught.mjs')], { GUARD_LOG: outer });
  assert.notEqual(r.code, 0);
  const recs = fs.readFileSync(outer, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(recs.some((x) => x.kind === 'BLOCKED_CONNECTION' && x.host === '203.0.113.9'));
  assert.ok(recs.some((x) => x.kind === 'summary'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('G6: the self-test passes with the real guard: every outside attempt stopped by the guard, none reached the spy, local works', () => {
  const r = guardSelfTest();
  assert.equal(r.ok, true, r.problems.join('; '));
  assert.deepEqual(r.details.probe.spy.outside, []);
  for (const x of Object.values(r.details.probe.outside)) assert.match(x.error, /test guard: blocked a connection/);
  assert.equal(r.details.probe.local.ok, true);
  assert.ok(r.details.blocked >= 5);
});

test('G7: the self-test fails with a guard that lets connections through, and the spy stops them (nothing leaves)', () => {
  const r = guardSelfTest({ guard: path.join(ROOT, FX, 'leaky-guard.mjs') });
  assert.equal(r.ok, false);
  assert.ok(r.details.probe.spy.outside.length >= 4, JSON.stringify(r.details.probe.spy));
  for (const x of Object.values(r.details.probe.outside)) assert.equal(x.ok, false, 'no outside connection succeeded');
  assert.ok(r.problems.some((p) => /let \d+ outside connection\(s\) through/.test(p)));
  assert.ok(r.problems.some((p) => /did not record the \.env attempt/.test(p)));
  assert.ok(r.problems.some((p) => /fetch: not stopped by the guard \(.*guard probe spy: refused/.test(p)), 'the spy, not the guard, stopped them');
});

test('G8: the self-test fails with no guard at all', () => {
  const r = guardSelfTest({ guard: null });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /the guard did not load in the probe/.test(p)));
  assert.ok(r.details.probe.spy.outside.length >= 4);
});

test('G9: the self-test fails with a guard that blocks connections but does not watch key files', () => {
  const dir = tmp();
  const src = fs.readFileSync(GUARD, 'utf8');
  const cut = src.replace(/for \(const name of \['readFileSync', 'openSync'\]\) \{[\s\S]*?\n\}\nconst origRead[\s\S]*?\n\};\n/, '');
  assert.notEqual(cut, src, 'the file watch was removed from the copy');
  const f = path.join(dir, 'guard-no-files.mjs');
  fs.writeFileSync(f, cut);
  const r = guardSelfTest({ guard: f });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems.filter((p) => !/did not record the (\.env|bot-wallet\.json) attempt/.test(p)), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('G10: the self-test fails when the tripwire is missing from the probe', () => {
  const r = guardSelfTest({ tripwire: null });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ['the tripwire did not load in the probe']);
});

test('G12: the self-test fails with a guard that also blocks local connections', () => {
  const dir = tmp();
  const src = fs.readFileSync(GUARD, 'utf8');
  const cut = src.replace('if (LOCAL.test(h)) {', 'if (false) {');
  assert.notEqual(cut, src);
  const f = path.join(dir, 'guard-blocks-local.mjs');
  fs.writeFileSync(f, cut);
  const r = guardSelfTest({ guard: f });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ['the local connection failed (test guard: blocked a connection to 127.0.0.1:' + r.details.probe.local.error.split(':').pop() + ')']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('G13: proxy settings are refused or removed, so no request can leave through a local proxy', () => {
  const refused = runner([path.join(FX, 'clean.mjs')], { NODE_OPTIONS: '--use-env-proxy' });
  assert.equal(refused.code, 4);
  assert.match(refused.out, /--use-env-proxy/);
  assert.doesNotMatch(refused.out, ANY_PASS, 'no test ran');
  const env = runner([path.join(FX, 'proxy-env.mjs')], { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NODE_USE_ENV_PROXY: '1' });
  assert.equal(env.code, 0, env.out);
  assert.match(env.out, PASS_1);
});

test('G11: the runner itself starts the self-test first and refuses to run tests when it fails', () => {
  const src = fs.readFileSync(path.join(ROOT, 'test', 'run.mjs'), 'utf8');
  const selfAt = src.indexOf('const self = guardSelfTest();');
  assert.ok(selfAt > 0);
  assert.ok(selfAt < src.indexOf('spawnSync(process.execPath, [importFlag'), 'before the tests start');
  assert.match(src, /if \(!self\.ok\) \{[\s\S]*?process\.exit\(4\);/);
});

test('Step 5 leaves the live lock permanently on', () => {
  assert.equal(LIVE_LOCK, true);
});
