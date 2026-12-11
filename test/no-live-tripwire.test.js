// R1: proves the no-live tripwire is in place everywhere, catches every route into live mode, signing
// and execution, and that the test stand-ins can't be reached by the bot itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers.js'; // stops here if the tripwire is missing

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const list = (dir, re) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => re.test(f)).map((f) => path.join(dir, f));
const SRC = list('src', /\.js$/);

test('tripwire: loaded in this test process, nothing caught so far', () => {
  assert.ok(T, 'tripwire present');
  assert.equal(typeof T.hit, 'function');
  assert.ok(T.ledger, 'writes to the run ledger');
  assert.equal(T.hits.length, 0);
});

test('tripwire: a child process started by a test has it too (inherited, before any of its code)', () => {
  const r = spawnSync(process.execPath, ['-e', "process.exit(globalThis[Symbol.for('alexbot.no-live-tripwire')] ? 0 : 7)"], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('tripwire: every route into live mode, signing or execution is caught and recorded (child with its own ledger)', () => {
  const ledger = path.join(os.tmpdir(), `alexbot-tripwire-selftest-${process.pid}-${Date.now()}.jsonl`);
  fs.writeFileSync(ledger, '');
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'tripwire-selftest-child.mjs')], { encoding: 'utf8', env: { ...process.env, ALEX_TRIPWIRE_LEDGER: ledger }, timeout: 120_000 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('SELFTEST '));
    assert.ok(line, `no result from the child: ${r.stderr.slice(-1500)}`);
    const res = JSON.parse(line.slice('SELFTEST '.length));
    const routes = [
      "setMode('live')",
      'reading a live mode',
      'saving a live mode',
      'CopyTrader.liveSwap',
      'Jupiter.execute',
      'FakeJupiter.execute',
      'crypto.sign',
      "import { sign } from 'node:crypto'",
      'crypto.createSign',
      'WebCrypto subtle.sign',
      'wallet.js signTransaction',
      "the app's trader setMode('live')",
      // another copy of the bot (the release check runs v4.7.0 from another folder), armed with armCopy
      "another copy: setMode('live')",
      'another copy: reading a live mode',
      'another copy: saving a live mode',
      'another copy: liveSwap',
      'another copy: Jupiter.execute',
    ];
    assert.equal(res.otherCopyIsSeparate, true, 'the other copy has its own classes');
    assert.equal(res.armed?.length, 1, 'the armed copy is recorded');
    for (const name of routes) {
      assert.ok(res[name], `route not tried: ${name}`);
      assert.ok(res[name].hits >= 1, `not caught: ${name} (${JSON.stringify(res[name])})`);
      assert.equal(res[name].threw, true, `did not stop: ${name}`);
    }
    // R1.3 requirement change (approved): these routes used to reach the tripwire; the safety lock now
    // refuses them first, with its message, so nothing reaches setMode (0 hits). The app's own trader
    // is still caught directly (above).
    for (const name of ['Telegram /live CONFIRM', 'Telegram 💰 live! tap', 'dashboard /api/mode live']) {
      assert.ok(res[name], `route not tried: ${name}`);
      assert.equal(res[name].threw, false, `not refused with the lock's message: ${name} (${JSON.stringify(res[name])})`);
      assert.equal(res[name].hits, 0, `reached the tripwire instead of being refused first: ${name}`);
    }
    assert.equal(res.modeAfterAll, 'practice', 'the app never went live');
    assert.notEqual(r.status, 0, 'a process with tripwire hits exits with a failure code');
    const recs = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(recs.some((x) => x.kind === 'loaded'));
    assert.ok(recs.filter((x) => x.kind === 'hit').length >= routes.length, 'every hit is in the ledger');
  } finally {
    fs.rmSync(ledger, { force: true });
  }
});

test('stand-ins and the tripwire are test-only: the bot never imports or reaches them', () => {
  for (const f of SRC) {
    const s = read(f);
    assert.doesNotMatch(s, /from ['"][^'"]*\/test\//, `${f} imports from test/`);
    assert.doesNotMatch(s, /alexbot\.no-live-tripwire|withSignStandIn|liveStandIn|addressOnlyWallet/, `${f} mentions test-only code`);
    assert.doesNotMatch(s, /\.liveSwap\s*=/, `${f} replaces liveSwap`);
    assert.doesNotMatch(s, /\.setMode\s*=/, `${f} replaces setMode`);
  }
  // copyBuyAs: defined once, called by the bot only from copyBuy with the current mode.
  const trader = read('src/trader.js');
  assert.equal((trader.match(/copyBuyAs\(/g) ?? []).length, 2, 'definition + the one call in copyBuy');
  assert.match(trader, /async copyBuy\(owner, ev, signature, receivedAt\) \{\n\s*if \(liveLocked\(this\.mode\)\) return this\.refuseLive\('buy', ev\.mint\);[^\n]*\n\s*return this\.copyBuyAs\(this\.mode, owner, ev, signature, receivedAt\);/);
  for (const f of SRC.filter((x) => !x.endsWith('trader.js'))) assert.doesNotMatch(read(f), /copyBuyAs/, f);
  // The package's start scripts never load anything from test/.
  const pkg = JSON.parse(read('package.json'));
  for (const [name, cmd] of Object.entries(pkg.scripts)) if (name !== 'test') assert.doesNotMatch(cmd, /test\//, `script ${name}`);
});

test('signing exists in exactly one place in the bot (wallet.js), and only through crypto.sign', () => {
  const signing = /crypto\.sign\(|createSign\(|subtle\.sign\(|\bsign\s*\(\s*null/;
  for (const f of SRC) {
    const lines = read(f).split('\n').filter((l) => signing.test(l));
    if (f.endsWith('wallet.js')) assert.deepEqual(lines.map((l) => l.trim()), ['const signature = crypto.sign(null, message, kp.privateKey);']);
    else assert.deepEqual(lines, [], `${f} signs`);
  }
  assert.match(read('src/wallet.js'), /^import crypto from 'node:crypto';$/m, 'wallet.js uses the crypto object the tripwire replaces');
});

test('no test can run without the tripwire, and only this file may point a child at another ledger', () => {
  for (const f of list('test', /\.test\.js$/)) {
    const s = read(f);
    assert.ok(/from '\.\/(helpers|fakeworld|crashkit|randomcrash-kit)\.js'|import '\.\/helpers\.js'/.test(s), `${f} doesn't load the tripwire check`);
    if (!f.endsWith('no-live-tripwire.test.js')) assert.doesNotMatch(s, /ALEX_TRIPWIRE_LEDGER/, f);
  }
  for (const f of [...list('test', /-child\.mjs$/), ...list('test/long', /\.mjs$/)]) {
    assert.match(read(f), /alexbot\.no-live-tripwire|from '\.\.?\/helpers\.js'|from '\.\/helpers\.js'/, `${f} must refuse to run without the tripwire`);
  }
  for (const f of list('test', /\.(js|mjs)$/).filter((x) => !/no-live-tripwire|tripwire-selftest-child|run\.mjs/.test(x))) {
    assert.doesNotMatch(read(f), /\.setMode\('live'\)/, `${f} switches to live directly`);
  }
  assert.equal(JSON.parse(read('package.json')).scripts.test, 'node test/run.mjs');
});
