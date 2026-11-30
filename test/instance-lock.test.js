// R2: one Alex Bot per data folder and per bot wallet on this computer. OS-held slots (Linux: abstract
// sockets, as tested here; Windows: named pipes, checked natively on Alex's PC) plus data/alex-bot.lock.
// Practice only; no trading happens in these tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireFolderLock, acquireWalletLock, isStale, slotName, LOCK_FILE } from '../src/instance-lock.js';
import { tmpDir, randomAddress, waitFor } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const quiet = { info() {}, warn() {}, error() {} };

function child(args) {
  const p = spawn(process.execPath, [path.join(HERE, 'lock-child.mjs'), JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
  let out = '';
  p.stdout.on('data', (c) => (out += c));
  const answer = waitFor(() => out.includes('\n') && JSON.parse(out.split('\n')[0]), { what: 'child answer', timeoutMs: 15000 });
  return { p, answer };
}
const killed = (p) => new Promise((r) => (p.exitCode != null || p.signalCode ? r() : (p.once('exit', r), p.kill('SIGKILL'))));

test('K1: a second copy in the same process and folder is refused; after release the folder can be taken again', async () => {
  const dir = tmpDir();
  const a = await acquireFolderLock(dir, { version: 't', log: quiet });
  await assert.rejects(acquireFolderLock(dir, { version: 't', log: quiet }), (e) => e.lockRefused?.reason === 'folder-in-use');
  const rec = JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8'));
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.computer, os.hostname());
  assert.match(rec.token, /^[0-9a-f]{32}$/);
  await a.release();
  assert.equal(fs.existsSync(path.join(dir, LOCK_FILE)), false, 'our lock file removed');
  const b = await acquireFolderLock(dir, { version: 't', log: quiet });
  await b.release();
});

test('K2: another process holds the folder → refused; after it is killed (SIGKILL) its lock file is stale and replaced', async () => {
  const dir = tmpDir();
  const c = child({ dataDir: dir });
  assert.deepEqual(await c.answer, { got: true });
  await assert.rejects(acquireFolderLock(dir, { version: 't', log: quiet }), (e) => e.lockRefused?.reason === 'folder-in-use');
  await killed(c.p);
  const left = JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8'));
  assert.equal(left.pid, c.p.pid, 'the killed copy left its lock file');
  const warns = [];
  const mine = await acquireFolderLock(dir, { version: 't', log: { ...quiet, warn: (m) => warns.push(m) } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
  assert.match(warns.join('\n'), /Replaced a stale lock file/);
  await mine.release();
});

for (const [label, content] of [['empty', ''], ['spaces only', '  \n'], ['not JSON', '{oops'], ['no token', '{"pid":1}']]) {
  test(`K3: a lock file that can't be read (${label}) → refused, and the file is kept exactly`, async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, LOCK_FILE), content);
    await assert.rejects(acquireFolderLock(dir, { version: 't', log: quiet }), (e) => e.lockRefused?.reason === 'lock-unreadable' && /kept as it is/.test(e.message));
    assert.equal(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8'), content);
    // the folder's slot was given back: once the file is moved away, the folder can be taken
    fs.renameSync(path.join(dir, LOCK_FILE), path.join(dir, 'moved-away.lock'));
    const ok = await acquireFolderLock(dir, { version: 't', log: quiet });
    await ok.release();
  });
}

test('K4: a lock file from another computer → refused (never assumed stale), file kept', async () => {
  const dir = tmpDir();
  const text = JSON.stringify({ computer: 'some-other-pc', pid: 4242, token: 'a'.repeat(32), pipe: 'x' });
  fs.writeFileSync(path.join(dir, LOCK_FILE), text);
  await assert.rejects(acquireFolderLock(dir, { version: 't', log: quiet }), (e) => e.lockRefused?.reason === 'lock-held' && /another computer/.test(e.message));
  assert.equal(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8'), text);
});

test('K5/K6 (staleness rules): only a gone slot is proof; on Linux a still-running PID with the same start identity is not stale', async () => {
  const base = { computer: 'pc', pid: 77, token: 't', pipe: 'other-slot', boot: 'b1', startIdentity: '555' };
  const opts = (over) => ({ ourSlot: 'our-slot', hostname: 'pc', platform: 'linux', probe: async () => 'gone', running: () => false, identityOf: () => '555', boot: () => 'b1', ...over });
  assert.equal((await isStale(base, opts())).stale, true, 'slot gone, PID not running');
  assert.equal((await isStale(base, opts({ probe: async () => 'held' }))).stale, false, 'slot held');
  assert.equal((await isStale(base, opts({ probe: async () => 'unknown' }))).stale, false, 'an unclear answer is not proof');
  assert.equal((await isStale(base, opts({ running: () => true }))).stale, false, 'same PID, same start identity, same boot: still that process');
  assert.equal((await isStale(base, opts({ running: () => true, identityOf: () => '999' }))).stale, true, 'PID reused by another process');
  assert.equal((await isStale(base, opts({ running: () => true, boot: () => 'b2' }))).stale, true, 'recorded before a reboot');
  assert.equal((await isStale(base, opts({ ourSlot: null }))).stale, false, "we don't hold our own slot");
  assert.equal((await isStale({ ...base, pipe: 'our-slot' }, opts({ probe: async () => 'held' }))).stale, true, 'its recorded slot is the one we hold now');
  assert.equal((await isStale(base, opts({ platform: 'win32', running: () => true }))).stale, true, 'Windows: the named pipe decides, not the PID');
  assert.equal((await isStale({ ...base, computer: 'other' }, opts())).stale, false, 'another computer');
});

test('K7: race — two processes start on the same folder at the same moment, 15 times: exactly one wins each time', { timeout: 120_000 }, async () => {
  for (let i = 0; i < 15; i++) {
    const dir = tmpDir();
    const go = Date.now() + 700;
    const a = child({ dataDir: dir, go });
    const b = child({ dataDir: dir, go });
    const got = [(await a.answer).got, (await b.answer).got];
    assert.equal(got.filter(Boolean).length, 1, `round ${i}: exactly one`);
    await killed(a.p);
    await killed(b.p);
  }
});

test('K8: the same bot wallet from two folders on this computer → the second is refused; another wallet is fine', async () => {
  const w = randomAddress();
  const c = child({ dataDir: tmpDir(), wallet: w });
  assert.deepEqual(await c.answer, { got: true });
  try {
    await assert.rejects(acquireWalletLock(w), (e) => e.lockRefused?.reason === 'wallet-in-use');
    const other = await acquireWalletLock(randomAddress());
    await other.release();
  } finally {
    await killed(c.p);
  }
  const again = await acquireWalletLock(w); // released by the OS when that copy died
  await again.release();
});

test('K9: slot names — Windows named pipes (case-insensitive paths), Linux abstract sockets, one per folder', () => {
  const win = slotName('folder', 'C:\\Users\\Aleqs\\Downloads\\alex-bot\\data', { platform: 'win32' });
  assert.match(win, /^\\\\\.\\pipe\\alexbot-folder-[0-9a-f]{24}$/);
  assert.equal(win, slotName('folder', 'c:\\users\\aleqs\\downloads\\alex-bot\\data', { platform: 'win32' }));
  assert.notEqual(win, slotName('folder', 'C:\\other\\data', { platform: 'win32' }));
  assert.notEqual(slotName('folder', 'X', { platform: 'win32' }), slotName('wallet', 'X', { platform: 'win32' }));
  assert.match(slotName('wallet', randomAddress(), { platform: 'linux' }), /^\0alexbot-wallet-[0-9a-f]{24}$/);
});

test('K10: no hard links on this file system → exclusive create is used instead', async () => {
  const dir = tmpDir();
  const lock = await acquireFolderLock(dir, { version: 't', log: quiet, deps: { link: () => { throw Object.assign(new Error('no links'), { code: 'EPERM' }); } } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8')).pid, process.pid);
  await lock.release();
});

test("K11: release removes the lock file only if it is still ours", async () => {
  const dir = tmpDir();
  const lock = await acquireFolderLock(dir, { version: 't', log: quiet });
  const foreign = JSON.stringify({ computer: 'pc', pid: 1, token: 'b'.repeat(32), pipe: 'y' });
  fs.writeFileSync(path.join(dir, LOCK_FILE), foreign);
  await lock.release();
  assert.equal(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf8'), foreign);
});
