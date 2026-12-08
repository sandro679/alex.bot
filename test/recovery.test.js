// R3 (L3): recovery after a safe stop. The damaged file is copied and verified (never renamed);
// candidates are listed read only; a restore writes one candidate's exact bytes only if nothing changed
// meanwhile, and the bot then starts with ALL trading stopped until you finish the review. Practice
// only, fake services, tripwire on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { listCandidates, beginRecovery, restoreCandidate, pendingReview, finishReview, REVIEW_FILE } from '../src/recovery.js';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const pos = (m, sym, i = 0) => ({ mint: m, symbol: sym, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1, buyTx: null });
const goodState = (n = 2) => {
  const practice = {};
  for (let i = 0; i < n; i++) {
    const m = randomAddress();
    practice[m] = pos(m, `R${i}`, i);
  }
  return { version: 1, mode: 'practice', paused: false, positions: { practice, live: {} }, wallets: {}, history: [] };
};

/** Every file under a folder with its hash: proves "nothing changed". */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = sha(fs.readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

function dataWith({ state = '{broken', backups = { '2026-11-28': goodState(2), '2026-11-29': goodState(3) }, extra = {} } = {}) {
  const dir = tmpDir();
  if (state !== null) fs.writeFileSync(path.join(dir, 'state.json'), state);
  fs.mkdirSync(path.join(dir, 'backups'));
  for (const [d, s] of Object.entries(backups)) fs.writeFileSync(path.join(dir, 'backups', `state-${d}.json`), JSON.stringify(s));
  for (const [f, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), content);
  return dir;
}

test('RC1: candidates are listed read only (backups, .broken copies, temp files), with what each holds', () => {
  const dir = dataWith({ extra: { 'state.json.broken-1700000000000': '{"nope"', 'state.json.tmp': JSON.stringify(goodState(1)) } });
  const before = snapshot(dir);
  const list = listCandidates(dir);
  assert.deepEqual(snapshot(dir), before, 'nothing changed');
  const by = Object.fromEntries(list.map((c) => [c.file, c]));
  assert.equal(by['backups/state-2026-11-29.json'].usable, true);
  assert.equal(by['backups/state-2026-11-29.json'].practice, 3);
  assert.equal(by['backups/state-2026-11-28.json'].practice, 2);
  assert.equal(by['state.json.broken-1700000000000'].usable, false);
  assert.match(by['state.json.broken-1700000000000'].problem, /valid JSON/);
  assert.equal(by['state.json.tmp'].practice, 1);
  for (const c of list) if (c.usable) assert.match(c.sha256, /^[0-9a-f]{64}$/);
});

test('RC2: recovery begins by copying the damaged state.json (byte-verified, never renamed); a missing one needs no copy; a failed copy means read only', () => {
  const dir = dataWith({ state: '{damaged!' });
  const r = beginRecovery(dir);
  assert.equal(r.readOnly, false);
  assert.equal(fs.readFileSync(path.join(dir, r.preserved), 'utf8'), '{damaged!');
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), '{damaged!', 'not renamed or changed');
  assert.deepEqual(r.current, { sha256: sha(Buffer.from('{damaged!')), size: 9 });
  const missing = beginRecovery(dataWith({ state: null }));
  assert.deepEqual([missing.readOnly, missing.preserved, missing.current], [false, null, null]);
  const failed = beginRecovery(dataWith({ state: '{x' }), { preserve: () => ({ ok: false, step: 'write', error: 'disk full' }) });
  assert.equal(failed.readOnly, true);
  assert.match(failed.reason, /couldn't be copied safely into data\/preserved\/ \(step: write; system error: disk full\)/);
  const coded = beginRecovery(dataWith({ state: '{x' }), { preserve: () => ({ ok: false, step: 'create', error: "ENOTDIR: not a directory, open '/home/someone/data/preserved/x'", code: 'ENOTDIR' }) });
  assert.match(coded.reason, /\(step: create; system error: ENOTDIR\)$/, 'W2: the step and the error code');
  assert.doesNotMatch(coded.reason, /home|someone|open '/, 'W2: no path');
});

test('RC3: a restore writes the chosen file\'s exact bytes, then the review marker keeps trading stopped', () => {
  const dir = dataWith();
  const rec = beginRecovery(dir);
  const c = listCandidates(dir).find((x) => x.file === 'backups/state-2026-11-29.json');
  const m = restoreCandidate(dir, { rel: c.file, sha256: c.sha256, recovery: rec, now: 123 });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), fs.readFileSync(path.join(dir, c.file)), 'exact bytes');
  assert.deepEqual(m, { restoredFrom: c.file, sha256: c.sha256, at: 123, preserved: rec.preserved });
  assert.deepEqual(pendingReview(dir), m);
  assert.equal(finishReview(dir, { now: 456 }), true);
  assert.equal(pendingReview(dir), null);
  assert.ok(fs.existsSync(path.join(dir, 'recovery-review.done-456.json')), 'kept as a dated record');
});

test('RC4: a refused restore changes nothing (candidate changed, state.json changed, unusable, not a candidate, read-only recovery)', () => {
  const dir = dataWith({ extra: { 'state.json.broken-1': '{bad' } });
  const rec = beginRecovery(dir);
  const c = listCandidates(dir).find((x) => x.file === 'backups/state-2026-11-29.json');
  const before = snapshot(dir);
  const tries = [
    [{ rel: c.file, sha256: 'f'.repeat(64), recovery: rec }, /changed since it was shown/],
    [{ rel: 'state.json.broken-1', sha256: 'x', recovery: rec }, /can't be used/],
    [{ rel: '../../etc/passwd', sha256: 'x', recovery: rec }, /isn't a recovery candidate/],
    [{ rel: c.file, sha256: c.sha256, recovery: { ...rec, readOnly: true } }, /read-only/],
    [{ rel: c.file, sha256: c.sha256, recovery: { ...rec, current: { sha256: '0'.repeat(64), size: 1 } } }, /state.json changed since recovery began/],
  ];
  for (const [args, re] of tries) {
    assert.throws(() => restoreCandidate(dir, args), re);
    assert.deepEqual(snapshot(dir), before, `nothing changed (${re})`);
  }
});

test('RC9: an unreadable review marker still counts as a pending review (trading stays stopped)', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, REVIEW_FILE), '{oops');
  assert.equal(pendingReview(dir).unreadable, true);
});

// ------------------------------------------------------------------ in the app

function call(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function appOn(prepare) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  prepare(data);
  const start = () => createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  return { world, root, data, start, api: (a, p, b) => call(`${a.url}${p.slice(1)}`, b) };
}

test('RC5/RC8: damaged state → recovery on the dashboard → restore → bot runs with ALL trading stopped (sales refused, no backups) until the review is finished, also across a restart', async () => {
  const backup = goodState(2);
  const env = await appOn((d) => {
    fs.writeFileSync(path.join(d, 'state.json'), '{"version":1,"positions":');
    fs.mkdirSync(path.join(d, 'backups'));
    fs.writeFileSync(path.join(d, 'backups', 'state-2026-11-29.json'), JSON.stringify(backup));
  });
  let a = await env.start();
  try {
    const st = (await env.api(a, '/api/state')).json;
    assert.equal(st.safeStop.reason, 'unreadable');
    assert.equal(st.recovery.readOnly, false);
    assert.match(st.recovery.preserved, /^preserved\//);
    const list = (await env.api(a, '/api/recovery')).json;
    const c = list.candidates.find((x) => x.file === 'backups/state-2026-11-29.json');
    assert.equal(c.practice, 2);
    assert.equal((await env.api(a, '/api/recovery/restore', { file: c.file, sha256: c.sha256 })).status, 400, 'asks for confirmation first');
    const r = await env.api(a, '/api/recovery/restore', { file: c.file, sha256: c.sha256, confirm: true });
    assert.equal(r.status, 200);
    await waitFor(() => a.ctx.bot?.tg.polledOnce, { what: 'bot started after restore' });
    const bot = a.ctx.bot;
    const t = bot.trader;
    assert.equal(t.positionsList('practice').length, 2);
    assert.match(bot.store.tradingStop, /waiting for your review/);
    assert.match(t.saveBlockReason(), /waiting for your review/, 'no buys');
    const mint = t.positionsList('practice')[0].mint;
    assert.equal(await t.sellPosition('practice', mint, 1, 'stop-loss hit', { auto: true }), null, 'no automatic exit');
    const sale = await env.api(a, '/api/sell', { mode: 'practice', mint, openedAt: t.book('practice')[mint].openedAt });
    assert.equal(sale.status, 400);
    assert.match(sale.json.error, /Nothing was sold: a restored state is waiting for your review/);
    assert.equal(t.positionsList('practice').length, 2, 'nothing sold');
    bot.store.backup('2026-11-30');
    assert.equal(fs.existsSync(path.join(env.data, 'backups', 'state-2026-11-30.json')), false, 'no backups during review');
    await waitFor(() => env.world.sent.some((m) => /restored from backups\/state-2026-11-29\.json\. ALL TRADING IS STOPPED/.test(m.text) && /not managed/.test(m.text) && !/&lt;/.test(m.text)), { what: 'told', timeoutMs: 5000 });
    // Restart during the review: still stopped.
    await a.stop();
    a = await env.start();
    await waitFor(() => a.ctx.bot?.tg.polledOnce, { what: 'restarted' });
    assert.match(a.ctx.bot.store.tradingStop, /waiting for your review/);
    const review = (await env.api(a, '/api/recovery/review', {})).json;
    assert.equal(review.label, 'These positions are practice (paper) only: there is nothing on the chain to compare. Nothing here creates positions or trades.', 'W4: practice only');
    assert.equal(review.rows.length, 2);
    for (const x of review.rows) assert.match(x.note, /practice \(paper\): nothing on the chain/);
    assert.equal((await env.api(a, '/api/recovery/finish-review', {})).status, 400, 'asks for confirmation first');
    assert.equal((await env.api(a, '/api/recovery/finish-review', { confirm: true })).status, 200);
    assert.equal(a.ctx.bot.store.tradingStop, null, 'trading resumes');
    assert.equal(pendingReview(env.data), null);
    const m2 = a.ctx.bot.trader.positionsList('practice')[0];
    assert.ok(await a.ctx.bot.trader.sellPosition('practice', m2.mint, 1, 'you sold it', { retries: 0 }), 'sales work again');
  } finally {
    await a.stop();
    env.world.close();
  }
});

test('RC6: state.json missing while backups exist → recovery (never a fresh empty start)', async () => {
  const env = await appOn((d) => {
    fs.mkdirSync(path.join(d, 'backups'));
    fs.writeFileSync(path.join(d, 'backups', 'state-2026-11-29.json'), JSON.stringify(goodState(1)));
  });
  const a = await env.start();
  try {
    const st = (await env.api(a, '/api/state')).json;
    assert.equal(st.safeStop.reason, 'missing');
    assert.equal(st.recovery.preserved, null);
    assert.equal(fs.existsSync(path.join(env.data, 'state.json')), false, 'no empty state.json written');
    assert.equal((await env.api(a, '/api/recovery')).json.candidates.length, 1);
  } finally {
    await a.stop();
    env.world.close();
  }
});

test('RC7: the damaged file can\'t be copied → recovery is read only and a restore is refused (nothing changed)', async () => {
  const env = await appOn((d) => {
    fs.writeFileSync(path.join(d, 'state.json'), '{bad');
    fs.writeFileSync(path.join(d, 'preserved'), 'a file where the folder should be');
    fs.mkdirSync(path.join(d, 'backups'));
    fs.writeFileSync(path.join(d, 'backups', 'state-2026-11-29.json'), JSON.stringify(goodState(1)));
  });
  const a = await env.start();
  try {
    const st = (await env.api(a, '/api/state')).json;
    assert.equal(st.recovery.readOnly, true);
    const before = snapshot(env.data);
    const c = (await env.api(a, '/api/recovery')).json.candidates[0];
    const r = await env.api(a, '/api/recovery/restore', { file: c.file, sha256: c.sha256, confirm: true });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /read-only/);
    const after = snapshot(env.data);
    delete before['alex-bot.lock'];
    delete after['alex-bot.lock'];
    assert.deepEqual(after, before);
  } finally {
    await a.stop();
    env.world.close();
  }
});
