// R1.3: keeping the exact original bytes of state.json before the bot rewrites it, when some saved
// live positions are damaged (S5). This file only does file work; wallet-identity.js records the
// result in the state (the quarantine).
//
// Steps, each must pass before the next:
//   1. (caller) read state.json once; its SHA-256 and size are the reference
//   2. create data/preserved/ if missing; on Linux fsync data/ (records the new folder)
//   3. create a uniquely named copy with 'wx' (never overwrites; up to 5 names), write, fsync, close
//   4. read the copy back: exactly the same bytes, SHA-256 and size
//   5. fsync data/preserved/ (records the new file). On Windows a folder can't be fsynced from Node:
//      reported as "unavailable", not as a failure.
// Any failure → { ok: false } and the caller stops safely without writing state.json. Nothing in
// data/preserved/ is ever overwritten, renamed or deleted.
//
// Durability: a process crash at any point leaves at least one exact copy of the original (the old
// state.json, the new one with its embedded copy, or this file). After an operating-system crash or
// power loss, Linux guarantees this file (contents and name) is on disk before state.json is rewritten,
// if the drive honours flushes. On Windows only the file's contents are flushed; that its name is on
// disk first is not guaranteed (the embedded copy in state.json covers it). No software can promise
// anything if a drive ignores flushes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const MAX_NAMES = 5;

function fsyncDir(ops, dir) {
  const fd = ops.openSync(dir, 'r');
  try {
    ops.fsyncSync(fd);
  } finally {
    ops.closeSync(fd);
  }
}

/** A unique, Windows-safe file name. */
export function preservedName({ now = Date.now(), pid = process.pid, rand = () => crypto.randomBytes(8).toString('hex') } = {}) {
  const t = new Date(now).toISOString().replace(/[-:]/g, '').replace('.', '');
  return `state-${t}-${pid}-${rand()}-malformed.json`;
}

/**
 * Steps 2–5. `ops` (fs functions) and `rand` exist for the tests (operation order, injected failures,
 * name collisions); production uses node:fs and crypto.randomBytes.
 * Returns { ok: true, file, path, sha256, size, dirSync: 'done' | 'unavailable' } or { ok: false, step, error, code? }.
 */
export function preserveOriginal({ dataDir, bytes, platform = process.platform, ops = fs, rand, now = Date.now(), pid = process.pid }) {
  const dir = path.join(dataDir, 'preserved');
  const win = platform === 'win32';
  let step = 'folder';
  try {
    if (!ops.existsSync(dir)) {
      ops.mkdirSync(dir);
      if (!win) fsyncDir(ops, dataDir);
    }
    step = 'create';
    let fd = null;
    let name = null;
    for (let i = 0; i < MAX_NAMES && fd === null; i++) {
      name = preservedName({ now, pid, ...(rand ? { rand } : {}) });
      try {
        fd = ops.openSync(path.join(dir, name), 'wx');
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    if (fd === null) return { ok: false, step, error: `${MAX_NAMES} file names were already taken` };
    const file = path.join(dir, name);
    step = 'write';
    try {
      let off = 0;
      while (off < bytes.length) off += ops.writeSync(fd, bytes, off, bytes.length - off);
      step = 'fsync';
      ops.fsyncSync(fd);
    } finally {
      ops.closeSync(fd);
    }
    step = 'verify';
    const back = ops.readFileSync(file);
    if (!Buffer.isBuffer(back) || !back.equals(bytes) || sha256(back) !== sha256(bytes) || back.length !== bytes.length) return { ok: false, step, error: 'the copy read back differently' };
    step = 'folder-sync';
    let dirSync = 'unavailable';
    if (!win) {
      fsyncDir(ops, dir);
      dirSync = 'done';
    }
    // `file` uses '/' on every system, the form store.js lists and recovery looks up.
    return { ok: true, file: `preserved/${name}`, path: file, sha256: sha256(bytes), size: bytes.length, dirSync };
  } catch (e) {
    return { ok: false, step, error: e.message, ...(e.code ? { code: e.code } : {}) };
  }
}
