// R2 (L2, writer check, L20): saves that fail are reported and retried, never a crash; buys stop
// while saving fails and resume when it works; another program changing state.json stops all trading
// and is never overwritten; a stopped copy never writes again and runs nothing from a late poll.
// A failing disk is simulated by a folder named state.json.tmp (the durable write then fails exactly
// as on a broken disk, even for root). Practice only, fake services, tripwire on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store, fingerprint } from '../src/store.js';
import { Telegram } from '../src/telegram.js';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;

function newStore(prepare) {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  if (prepare) prepare(file);
  const logs = [];
  const log = { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) };
  return { store: new Store(file, { log }), file, dir, logs };
}
const breakDisk = (file) => fs.mkdirSync(`${file}.tmp`);
const fixDisk = (file) => fs.rmSync(`${file}.tmp`, { recursive: true, force: true });

test('S1: a failing background save is recorded, reported once and retried; it never throws out of the timer; it recovers', async () => {
  const { store, file } = newStore();
  store.saveNow();
  const failures = [];
  const recovered = [];
  store.onSaveFailure = (f) => failures.push(f);
  store.onSaveRecovered = (f) => recovered.push(f);
  breakDisk(file);
  store.data.paused = true;
  store.save();
  await waitFor(() => store.saveFail, { what: 'failure recorded' });
  assert.equal(failures.length, 1, 'reported once');
  assert.equal(store.unsaved, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).paused, false, 'the old file is unchanged');
  fixDisk(file);
  await waitFor(() => !store.saveFail, { what: 'retried and recovered', timeoutMs: 8000 });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].count >= 1, true);
  assert.equal(store.unsaved, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).paused, true);
});

test('S2: "unsaved" clears only after a save that started after the latest change', () => {
  const { store } = newStore();
  store.save(); // change 1
  store.saveNow(); // covers change 1
  assert.equal(store.unsaved, false);
  store.save(); // change 2, not saved yet
  assert.equal(store.unsaved, true);
  store.saveNow();
  assert.equal(store.unsaved, false);
});

test('S3: a save requested during a save runs once afterwards (no nesting, no lost change)', async () => {
  const { store, file } = newStore();
  store.saveNow();
  let nested = 0;
  store.onSaveRecovered = null;
  const real = store.checkWriter.bind(store);
  store.checkWriter = () => {
    real();
    if (nested++ === 0) {
      store.data.paused = true;
      store.saveNow(); // nested: must not write now
    }
  };
  store.saveNow();
  await waitFor(() => JSON.parse(fs.readFileSync(file, 'utf8')).paused === true, { what: 'follow-up save' });
});

test('S4: saveSeq is persisted and grows by one per successful save, never on a failed one', () => {
  const { store, file } = newStore();
  store.saveNow();
  store.saveNow();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).saveSeq, 2);
  breakDisk(file);
  assert.throws(() => store.saveNow());
  assert.equal(store.data.saveSeq, 2, 'not counted');
  fixDisk(file);
  store.saveNow();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).saveSeq, 3);
});

for (const [name, change, detail] of [
  ['changed', (f) => fs.writeFileSync(f, JSON.stringify({ version: 1, edited: 'by hand' })), /changed by another program/],
  ['deleted', (f) => fs.rmSync(f), /deleted by another program/],
]) {
  test(`W1: state.json ${name} by another program: not overwritten, conflict recorded and reported, every later save refused`, () => {
    const { store, file } = newStore();
    store.saveNow();
    const conflicts = [];
    store.onWriterConflict = (c) => conflicts.push(c);
    change(file);
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    store.data.paused = true;
    assert.throws(() => store.saveNow(), (e) => e.code === 'WRITER_CONFLICT');
    assert.equal(conflicts.length, 1);
    assert.match(conflicts[0].detail, detail);
    const after = fs.existsSync(file) ? fs.readFileSync(file) : null;
    assert.deepEqual(after, before, 'exactly as the other program left it');
    store.save(); // background: refused quietly
    assert.throws(() => store.saveNow(), (e) => e.code === 'WRITER_CONFLICT');
    assert.equal(conflicts.length, 1, 'reported once');
  });
}

test('W2: state.json created by another program after a start without one: conflict, not overwritten', () => {
  const { store, file } = newStore();
  fs.writeFileSync(file, '{"version":1,"from":"elsewhere"}');
  assert.throws(() => store.saveNow(), (e) => e.code === 'WRITER_CONFLICT' && /created by another program/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"from":"elsewhere"}');
});

test('W3: no false alarm: many own saves, a daily backup, and a start on an existing file', () => {
  const { store, file, dir } = newStore((f) => fs.writeFileSync(f, JSON.stringify({ version: 1, paused: false })));
  assert.deepEqual(store.lastWritten, fingerprint(fs.readFileSync(file)));
  for (let i = 0; i < 20; i++) {
    store.data.paused = i % 2 === 0;
    store.saveNow();
  }
  store.backup('2026-11-30');
  store.saveNow();
  assert.equal(store.writerConflict, null);
  assert.ok(fs.existsSync(path.join(dir, 'backups', 'state-2026-11-30.json')));
});

test('L20 (store): after close() nothing is ever written', () => {
  const { store, file } = newStore();
  store.saveNow();
  const bytes = fs.readFileSync(file);
  store.close();
  store.data.paused = true;
  store.save();
  assert.throws(() => store.saveNow(), /stopped: nothing is written/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('L20 (Telegram): stop() abandons the waiting poll at once and runs nothing it returns', async () => {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  try {
    const handled = [];
    const tg = new Telegram({ token: TOKEN, ownerId: OWNER, apiBase: world.env.TELEGRAM_API_BASE, log: quietLog });
    tg.onCommand = async (cmd) => handled.push(cmd);
    tg.handleUpdate = async (u) => handled.push(u.update_id);
    await tg.start();
    await waitFor(() => tg.polledOnce, { what: 'first poll' });
    await sleep(200); // now waiting in a long poll
    const t0 = Date.now();
    tg.stop();
    world.say('/status'); // arrives after the stop: must not run
    await sleep(800);
    assert.ok(Date.now() - t0 < 2000, 'the loop ended without waiting for the poll');
    assert.deepEqual(handled, [], 'nothing from the abandoned poll ran');
  } finally {
    world.close();
  }
});

// ------------------------------------------------------------ in the running app

async function app() {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const P = randomAddress();
  const pos = { mint: P, symbol: 'PPP', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000, boughtSol: 0.1, buyTx: null };
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ mode: 'practice', positions: { practice: { [P]: pos }, live: {} } }));
  const a = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  await waitFor(() => a.ctx.bot?.tg.polledOnce, { what: 'bot started' });
  return { world, app: a, bot: a.ctx.bot, t: a.ctx.bot.trader, store: a.ctx.bot.store, file: path.join(root, 'data', 'state.json'), P, close: async () => (await a.stop(), world.close()) };
}

test('S5 (app): while saving fails, new buys are blocked and sales continue; you are told; buys resume when saving works', async () => {
  const s = await app();
  try {
    const n = s.world.sent.length;
    breakDisk(s.file);
    s.t.state.paused = false;
    s.store.save();
    await waitFor(() => s.world.sent.slice(n).some((m) => /I can't save to disk/.test(m.text)), { what: 'told', timeoutMs: 4000 });
    assert.match(s.t.saveBlockReason(), /saving to disk is failing/);
    const r = await s.t.sellPosition('practice', s.P, 1, 'you sold it', { retries: 0 });
    assert.ok(r, 'a sale still works while saving fails');
    fixDisk(s.file);
    await waitFor(() => s.world.sent.slice(n).some((m) => /Saving to disk works again/.test(m.text)), { what: 'recovered', timeoutMs: 9000 });
    assert.equal(s.t.saveBlockReason(), null);
  } finally {
    fixDisk(s.file);
    await s.close();
  }
});

test('W4 (app): another program changes state.json: you are told, nothing is overwritten, buys and sales stop', async () => {
  const s = await app();
  try {
    const n = s.world.sent.length;
    fs.writeFileSync(s.file, JSON.stringify({ version: 1, note: 'written by someone else' }));
    const edited = fs.readFileSync(s.file);
    s.store.save();
    await waitFor(() => s.world.sent.slice(n).some((m) => /changed by another program/.test(m.text) && /stopped all trading/.test(m.text)), { what: 'told', timeoutMs: 4000 });
    assert.match(s.t.saveBlockReason(), /trading is stopped/);
    assert.equal(await s.t.sellPosition('practice', s.P, 1, 'you sold it', { retries: 0 }), null, 'no sale');
    assert.ok(s.t.book('practice')[s.P], 'position kept');
    await sleep(400);
    assert.deepEqual(fs.readFileSync(s.file), edited, 'not overwritten');
  } finally {
    await s.close();
  }
});

test('K12 (app): a second app on the same data folder is refused and shows why; the first keeps running', async () => {
  const s = await app();
  try {
    const root = path.dirname(path.dirname(s.file));
    const second = await createApp({ rootDir: root, port: 0, env: { ...s.world.env }, log: quietLog, onQuit: () => {} });
    try {
      await waitFor(() => second.ctx.lockRefused, { what: 'refused' });
      assert.equal(second.ctx.bot ?? null, null);
      assert.match(second.ctx.startError, /Another Alex Bot is already running with this data folder/);
      assert.equal(s.bot.store.writerConflict, null, 'the first copy is untouched');
      s.store.saveNow();
    } finally {
      await second.stop();
    }
  } finally {
    await s.close();
  }
});
