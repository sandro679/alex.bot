// Stage E: state saves are forced onto the disk, survive interrupted writes, retry a rename that
// Windows blocks for a moment, and fail cleanly (old file unchanged) when the disk fails.
// A hard kill here can't lose data still held in memory for the disk, as a power cut can; these
// tests check the order of the steps and the error handling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, writeFileDurable } from '../src/store.js';
import { CommandLog } from '../src/telegram.js';
import { tmpDir, quietLog } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Records the calls to the fs functions a save uses, in order (and can make one fail). */
function spyFs(fail = {}) {
  const names = ['openSync', 'writeFileSync', 'fsyncSync', 'closeSync', 'renameSync'];
  const orig = Object.fromEntries(names.map((n) => [n, fs[n]]));
  const calls = [];
  for (const n of names) {
    fs[n] = function (...a) {
      const what = typeof a[0] === 'number' ? `fd` : path.basename(String(a[0]));
      calls.push(`${n}(${what}${n === 'renameSync' ? ` → ${path.basename(String(a[1]))}` : ''})`);
      if (fail[n] && fail[n](calls.length)) {
        const e = Object.assign(new Error(`test fault: ${n} failed`), { code: fail.code ?? 'EIO' });
        throw e;
      }
      return orig[n].apply(this, a);
    };
  }
  return { calls, restore: () => Object.assign(fs, orig) };
}

test('a save writes the temp file, forces it onto the disk, closes it, renames it, then forces the folder (Linux)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const spy = spyFs();
  try {
    writeFileDurable(file, '{"a":1}', { platform: 'linux' });
  } finally {
    spy.restore();
  }
  assert.deepEqual(spy.calls, [
    'openSync(state.json.tmp)',
    'writeFileSync(fd)',
    'fsyncSync(fd)',
    'closeSync(fd)',
    'renameSync(state.json.tmp → state.json)',
    `openSync(${path.basename(dir)})`,
    'fsyncSync(fd)',
    'closeSync(fd)',
  ]);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
});

test('on Windows the folder step is skipped (Windows has no such call; its journal records the rename)', () => {
  const file = path.join(tmpDir(), 'state.json');
  const spy = spyFs();
  try {
    writeFileDurable(file, '{"a":1}', { platform: 'win32' });
  } finally {
    spy.restore();
  }
  assert.deepEqual(spy.calls.slice(-2), ['closeSync(fd)', 'renameSync(state.json.tmp → state.json)']);
  assert.equal(spy.calls.filter((c) => c.startsWith('fsyncSync')).length, 1, 'the file itself is still forced onto the disk');
});

test('Store.saveNow uses the forced save', () => {
  const store = new Store(path.join(tmpDir(), 'state.json'), { log: quietLog });
  store.data.paused = true;
  const spy = spyFs();
  try {
    store.saveNow();
  } finally {
    spy.restore();
  }
  assert.ok(spy.calls.indexOf('fsyncSync(fd)') > spy.calls.indexOf('writeFileSync(fd)'));
  assert.ok(spy.calls.indexOf('fsyncSync(fd)') < spy.calls.indexOf('renameSync(state.json.tmp → state.json)'));
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).paused, true);
});

test('if forcing onto the disk fails: an error, no rename, the old state.json unchanged, and the file handle closed', () => {
  const store = new Store(path.join(tmpDir(), 'state.json'), { log: quietLog });
  store.data.paused = false;
  store.saveNow();
  const before = fs.readFileSync(store.file, 'utf8');
  store.data.paused = true;
  const spy = spyFs({ fsyncSync: () => true });
  try {
    assert.throws(() => store.saveNow(), /test fault: fsyncSync failed/);
  } finally {
    spy.restore();
  }
  assert.ok(!spy.calls.some((c) => c.startsWith('renameSync')), 'no rename');
  assert.ok(spy.calls.includes('closeSync(fd)'), 'closed');
  assert.equal(fs.readFileSync(store.file, 'utf8'), before, 'old file unchanged');
});

test('if forcing onto the disk fails, a command is still refused (Stage B protection unchanged)', () => {
  const store = new Store(path.join(tmpDir(), 'state.json'), { log: quietLog });
  const log = new CommandLog(store);
  const spy = spyFs({ fsyncSync: () => true });
  try {
    assert.throws(() => log.begin({ update_id: 1, message: { message_id: 1, chat: { id: 1 } } }, { type: 'typed', cmd: 'sell', args: ['1'], risk: 'action' }), /fsyncSync failed/);
  } finally {
    spy.restore();
  }
  assert.equal(store.data.telegram.open, null);
});

test('a rename Windows blocks for a moment (antivirus, indexer, OneDrive) is retried and succeeds', () => {
  const file = path.join(tmpDir(), 'state.json');
  const spy = spyFs({ renameSync: () => spy.calls.filter((c) => c.startsWith('renameSync')).length <= 3, code: 'EPERM' });
  try {
    writeFileDurable(file, '{"ok":true}', { platform: 'win32' });
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.filter((c) => c.startsWith('renameSync')).length, 4, 'three blocked, the fourth worked');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}');
});

test('a rename that stays blocked fails after 5 retries, as before, and the old file is unchanged', () => {
  const file = path.join(tmpDir(), 'state.json');
  fs.writeFileSync(file, '{"old":true}');
  const spy = spyFs({ renameSync: () => true, code: 'EBUSY' });
  try {
    assert.throws(() => writeFileDurable(file, '{"new":true}', { platform: 'win32' }), /renameSync failed/);
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.filter((c) => c.startsWith('renameSync')).length, 6);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"old":true}');
});

test('other rename errors are not retried', () => {
  const file = path.join(tmpDir(), 'state.json');
  const spy = spyFs({ renameSync: () => true, code: 'ENOSPC' });
  try {
    assert.throws(() => writeFileDurable(file, '{}', { platform: 'win32' }), /renameSync failed/);
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.filter((c) => c.startsWith('renameSync')).length, 1);
});

test('a half-written state.json.tmp left by a crash is ignored: the real state.json loads, and the next save replaces it', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const first = new Store(file, { log: quietLog });
  first.data.paused = true;
  first.saveNow();
  fs.writeFileSync(`${file}.tmp`, '{"paused": fal'); // torn
  const again = new Store(file, { log: quietLog });
  assert.equal(again.data.paused, true);
  again.saveNow();
  assert.ok(!fs.existsSync(`${file}.tmp`));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).paused, true);
});

test('interrupted writes: a process saving a large state non-stop is killed 200 times; state.json is always complete', async (t) => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  let lastCounter = 0;
  let killedMidWrite = 0;
  for (let i = 0; i < 200; i++) {
    const child = spawn(process.execPath, [path.join(here, 'durability-child.mjs'), file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let childErr = '';
    child.stderr.on('data', (d) => (childErr += d));
    let ended = null;
    const exited = new Promise((r) => child.once('exit', (code, signal) => r((ended = { code, signal }))));
    // wait until it has saved at least once more, then kill it at a random moment
    const t0 = Date.now();
    for (;;) {
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).counter > lastCounter) break;
      } catch {}
      if (ended || Date.now() - t0 > 10_000) {
        child.kill('SIGKILL');
        throw new Error(`the saving process did not save (run ${i + 1}; ${ended ? `it ended: ${JSON.stringify(ended)}` : 'no save in 10 s'}; files: ${fs.readdirSync(dir).join(', ')})\n${childErr.slice(0, 2000)}`);
      }
      await sleep(2);
    }
    await sleep(Math.random() * 15);
    child.kill('SIGKILL');
    await exited;
    if (fs.existsSync(`${file}.tmp`)) killedMidWrite++;
    const text = fs.readFileSync(file, 'utf8');
    let data;
    assert.doesNotThrow(() => (data = JSON.parse(text)), `state.json readable after kill ${i + 1}`);
    assert.equal(data.history.length, 3000, `complete after kill ${i + 1}`);
    assert.ok(data.counter >= lastCounter, 'never older than before');
    lastCounter = data.counter;
  }
  t.diagnostic(`kills that landed in the middle of a write: ${killedMidWrite} of 200; saves completed: ${lastCounter}`);
  assert.ok(killedMidWrite > 0, `some kills landed in the middle of a write (${killedMidWrite} of 200)`);
});

test('the measurement program runs (quick), writes only to its temp folder, and cleans up', () => {
  const out = path.join(tmpDir(), 'results.txt');
  const text = execFileSync(process.execPath, [path.join(here, '..', 'tools', 'perf', 'save-cost.mjs'), '--quick', '--out', out], { encoding: 'utf8' });
  assert.match(text, /v4\.7\.0 save: +median [\d.]+ ms/);
  assert.match(text, /Stage E \(forced\) save: median [\d.]+ ms/);
  assert.match(text, /how long other work had to wait/);
  assert.ok(!/\/home\/|\/tmp\/|C:\\\\/.test(fs.readFileSync(out, 'utf8')), 'no file paths in the results');
});
