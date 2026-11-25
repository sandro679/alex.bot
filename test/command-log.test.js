// Unit tests for the Telegram command log (src/telegram.js, Stage B of the R1–R3 remediation):
// duplicate detection, immediate saves, failures, pruning, the view/action split, and
// compatibility with v4.7.0 state files in both directions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CommandLog, updateIdentity } from '../src/telegram.js';
import { riskOf } from '../src/commands.js';
import { Store, defaultState } from '../src/store.js';
import { Store as StoreV470 } from './fixtures/store-v4.7.0.js'; // exact copy of v4.7.0's src/store.js
import { tmpDir, quietLog } from './helpers.js';

const typed = (u, messageId, text = '/pause', chat = 4242) => ({ update_id: u, message: { message_id: messageId, text, date: 0, from: { id: chat }, chat: { id: chat } } });
const tap = (u, id, data = 'pause:1') => ({ update_id: u, callback_query: { id, data, from: { id: 4242 }, message: { message_id: 1, chat: { id: 4242 } } } });
const onDisk = (store) => JSON.parse(fs.readFileSync(store.file, 'utf8'));
const freshStore = () => new Store(path.join(tmpDir(), 'state.json'), { log: quietLog });

test('identity: chat + message for typed messages, the tap id for taps', () => {
  assert.equal(updateIdentity(typed(5, 77)), 'm:4242:77');
  assert.equal(updateIdentity(tap(6, 'cq9')), 'q:cq9');
  assert.equal(updateIdentity({ update_id: 1 }), null);
});

test('a duplicate needs the same update number AND the same identity', () => {
  const store = freshStore();
  const log = new CommandLog(store);
  const u = typed(100, 9001);
  log.begin(u, { type: 'typed', cmd: 'pause', args: [], risk: 'action' });
  log.finish(u);
  assert.equal(log.isHandled(typed(100, 9001)), true, 'the same update delivered again');
  assert.equal(log.isHandled(typed(100, 9002)), false, 'same number, different message: new (numbers can restart)');
  assert.equal(log.isHandled(typed(101, 9001)), false, 'different number: new');
  assert.equal(log.isHandled(typed(7, 5)), false, 'a lower number is accepted when it is genuinely new');
});

test('begin saves "in progress" to disk at once; finish saves "handled" together with what the command changed', () => {
  const store = freshStore();
  const log = new CommandLog(store);
  const u = typed(200, 9100, '/sell 1');
  log.begin(u, { type: 'typed', cmd: 'sell', args: ['1'], risk: 'action' });
  assert.deepEqual(onDisk(store).telegram.open, { u: 200, k: 'm:4242:9100', at: store.data.telegram.open.at, type: 'typed', cmd: 'sell', args: ['1'], risk: 'action' });
  store.data.paused = true; // the command's own change, not yet saved by the bot's normal (delayed) save
  log.finish(u);
  const d = onDisk(store);
  assert.equal(d.telegram.open, null);
  assert.equal(d.telegram.handled.length, 1);
  assert.equal(d.paused, true, 'the result and the "handled" mark are in the same write');
});

test('the text of a message to the AI is not stored', () => {
  const store = freshStore();
  const log = new CommandLog(store);
  log.begin(typed(1, 1, 'my secret plan'), { type: 'typed', cmd: 'text', risk: 'action' });
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes('secret plan'));
});

test('if "in progress" cannot be saved, begin throws and leaves nothing half-recorded', () => {
  const store = freshStore();
  const log = new CommandLog(store);
  store.saveNow = () => {
    throw new Error('disk full');
  };
  assert.throws(() => log.begin(typed(1, 1), { type: 'typed', cmd: 'pause', risk: 'action' }), /disk full/);
  assert.equal(store.data.telegram.open, null);
});

test('entries older than 24 hours are dropped, and at most 500 are kept', () => {
  let now = 1_000_000_000;
  const store = freshStore();
  const log = new CommandLog(store, { now: () => now });
  for (let i = 0; i < 600; i++) log.remember(typed(i, i));
  log.prune();
  assert.equal(log.data.handled.length, 500);
  assert.equal(log.data.handled[0].u, 100, 'the newest 500');
  now += 24 * 60 * 60 * 1000 + 1;
  log.prune();
  assert.equal(log.data.handled.length, 0);
});

test('a damaged telegram field is replaced by an empty log', () => {
  const store = freshStore();
  store.data.telegram = 'nonsense';
  const log = new CommandLog(store);
  assert.deepEqual(log.data, { handled: [], open: null });
  store.data.telegram = { handled: 5, open: 7 };
  assert.deepEqual(log.data, { handled: [], open: null });
});

test('riskOf: only commands that show something count as views', () => {
  for (const c of ['status', 'positions', 'wallets', 'settings', 'pnl', 'today', 'team', 'help', 'wallet', 'start']) assert.equal(riskOf('typed', c), 'view', c);
  assert.equal(riskOf('typed', 'live', []), 'view', '/live alone shows the checklist');
  for (const [c, a] of [['live', ['CONFIRM']], ['sell', ['1']], ['sell', ['all']], ['pause', []], ['resume', []], ['set', ['buy', '0.2']], ['size', ['x', '1']], ['rename', ['a', 'b']], ['add', ['x']], ['remove', ['x']], ['check', ['x']], ['practice', []], ['nonsense', []]]) {
    assert.equal(riskOf('typed', c, a), 'action', `/${c} ${a.join(' ')}`);
  }
  assert.equal(riskOf('typed', 'text', ['📊 Positions']), 'view', 'a keyboard button');
  assert.equal(riskOf('typed', 'text', ['how am I doing?']), 'action', 'a message to the AI');
  for (const d of ['v:pos', 's?:p:a:MINT', 's-:p:a:MINT', 'x', 'live?', 'sa?:p', 'rm?:ADDR']) assert.equal(riskOf('tap', d), 'view', d);
  for (const d of ['s!:p:a:MINT', 'sa!:p', 'pause:1', 'pause:0', 'mode:p', 'live!', 'add:ADDR', 'rm!:ADDR', 'wr!:ADDR', 'set:buy:0.1', 'chk:ADDR']) assert.equal(riskOf('tap', d), 'action', d);
});

test('compatibility: a v4.7.0 state file (no command log) loads with an empty log', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const old = { ...defaultState(), paused: true, wallets: { A: { name: 'king' } } };
  delete old.telegram;
  fs.writeFileSync(file, JSON.stringify(old));
  const store = new Store(file, { log: quietLog });
  assert.deepEqual(store.data.telegram, { handled: [], open: null });
  assert.equal(store.data.paused, true);
  assert.deepEqual(store.data.wallets, { A: { name: 'king' } });
});

test('compatibility: v4.7.0 reads a new state file normally and keeps the command log when it saves', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const store = new Store(file, { log: quietLog });
  const log = new CommandLog(store);
  const u = typed(300, 9300);
  log.begin(u, { type: 'typed', cmd: 'pause', risk: 'action' });
  store.data.paused = true;
  log.finish(u);
  const old = new StoreV470(file, { log: quietLog });
  assert.equal(old.data.paused, true);
  assert.equal(old.data.telegram.handled[0].u, 300);
  old.saveNow();
  assert.equal(onDisk(old).telegram.handled[0].u, 300);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('broken')).length, 0, 'v4.7.0 did not treat it as broken');
});
