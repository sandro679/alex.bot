// The bot's memory file: daily backups, and recovering from a damaged file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../src/store.js';
import { tmpDir, quietLog } from './helpers.js';

test('daily backups: one copy per day, only the last 7 kept, never overwritten', () => {
  const dir = tmpDir();
  const store = new Store(path.join(dir, 'state.json'), { log: quietLog });
  store.backup('2026-11-01'); // nothing saved yet: no backup
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
  store.data.mode = 'practice';
  store.saveNow();
  for (let d = 1; d <= 10; d++) store.backup(`2026-11-${String(d).padStart(2, '0')}`);
  const files = fs.readdirSync(path.join(dir, 'backups')).sort();
  assert.deepEqual(files, ['04', '05', '06', '07', '08', '09', '10'].map((d) => `state-2026-11-${d}.json`));
  store.data.paused = true; // a change after the day's backup (R1: tests never save a live mode)
  store.saveNow();
  store.backup('2026-11-10');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', 'state-2026-11-10.json'), 'utf8')).paused, false, "a day's backup is not overwritten");
  store.backup('../../evil');
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 7, 'bad names are ignored');
});

// R1.3 requirement change (approved, S1): a damaged state.json used to be renamed to .broken-… and the bot
// started with an empty portfolio. Now nothing is renamed, written or deleted: the store enters a safe
// stop (no saves, no backups) and the bot doesn't trade at all. Nothing crashes.
test('a damaged state.json is left exactly as it is: safe stop, nothing renamed or written (nothing crashes)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, '{ this is not json');
  const before = fs.readFileSync(file);
  const store = new Store(file, { log: quietLog });
  assert.equal(store.data.mode, 'practice', 'in memory only');
  assert.equal(store.safeStop.reason, 'unreadable');
  assert.deepEqual(fs.readdirSync(dir), ['state.json'], 'nothing renamed or added');
  assert.throws(() => store.saveNow(), /safe stop/);
  store.save();
  store.backup('2026-11-27');
  assert.ok(fs.readFileSync(file).equals(before), 'the original bytes are unchanged');
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  // Older saved files without the newer fields still load.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ mode: 'live', wallets: { X: { name: 'x' } }, daily: { date: '2026-11-01', spent: { practice: 1 } } }));
  const s2 = new Store(path.join(dir, 'state.json'), { log: quietLog });
  assert.equal(s2.data.mode, 'live');
  assert.deepEqual(s2.data.skips, []);
  assert.deepEqual(s2.data.walletStats, { practice: {}, live: {} });
  assert.deepEqual(s2.data.daily.pnl, { practice: 0, live: 0 });
  assert.equal(s2.data.stats.practice.skipped, 0);
});
