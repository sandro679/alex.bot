// R2: one Alex Bot per data folder, and one per bot wallet on this computer (accepted design, 26 Nov).
//
// - An OS-held slot per data folder: a named pipe on Windows (\\.\pipe\…), an abstract socket on
//   Linux. The operating system releases it when the process ends, however it ends.
// - data/alex-bot.lock: who holds the folder (computer, PID, start identity, boot, token, pipe name,
//   version). Created atomically (a temp file hard-linked into place; exclusive create if hard links
//   aren't supported). A blank or unreadable lock file: refuse to start and keep the file.
// - A lock file is stale only when: it was written on this computer, its recorded slot is gone
//   ("doesn't exist" / "refused" only; any other answer is not proof), we now hold our own slot,
//   and on Linux also its PID isn't running with the recorded start identity and boot. A running PID
//   alone never proves ownership, and its absence alone never proves staleness.
// - A second OS-held slot named from a hash of the bot wallet's public address: two v4.8.0 copies on
//   the same computer can't use the same wallet, even from different folders.
// Limits (documented): no protection across different computers; v4.7.0 doesn't know these locks;
// this is not a cross-machine lock. The coexistence rule stays mandatory.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const LOCK_FILE = 'alex-bot.lock';

export class LockRefusedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.code = 'LOCK_REFUSED';
    this.lockRefused = details;
  }
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);

/** The OS slot name for a data folder or a wallet. */
export function slotName(kind, key, { platform = process.platform } = {}) {
  const k = platform === 'win32' ? String(key).toLowerCase() : String(key);
  const id = `alexbot-${kind}-${hash(k)}`;
  if (platform === 'win32') return `\\\\.\\pipe\\${id}`;
  if (platform === 'linux') return `\0${id}`; // abstract socket: no file, released by the OS
  return path.join(os.tmpdir(), `${id}.sock`); // other systems: a socket file (checked before reuse)
}

/** Tries to reach a slot: 'held' (something answers), 'gone' (doesn't exist / refused), or 'unknown'. */
export function probeSlot(name, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(name);
    const done = (v) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done('unknown'), timeoutMs);
    sock.once('connect', () => done('held'));
    sock.once('error', (e) => done(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? 'gone' : 'unknown'));
  });
}

/** Takes an OS-held slot. Resolves to the listening server, or rejects with code SLOT_HELD. */
export async function acquireSlot(name, { platform = process.platform } = {}) {
  const listen = () =>
    new Promise((resolve, reject) => {
      const server = net.createServer((s) => s.end());
      server.once('error', reject);
      server.listen(name, () => {
        server.off('error', reject);
        server.unref();
        resolve(server);
      });
    });
  try {
    return await listen();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    // A socket file (not Windows, not Linux) can outlive its process: reuse it only if nothing answers.
    if (platform !== 'win32' && platform !== 'linux' && (await probeSlot(name)) === 'gone') {
      fs.rmSync(name, { force: true });
      return listen();
    }
    throw Object.assign(new Error('slot held'), { code: 'SLOT_HELD' });
  }
}

/** Linux only: the process's start time (in clock ticks since boot), or null. */
export function startIdentity(pid, { procRoot = '/proc' } = {}) {
  try {
    const stat = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return after[19] ?? null; // field 22 overall
  } catch {
    return null;
  }
}

export function bootId({ procRoot = '/proc' } = {}) {
  try {
    return fs.readFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'utf8').trim();
  } catch {
    return null;
  }
}

const pidRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * Decides whether a parsed lock file is stale. `ourSlot`: the slot we already hold.
 * Returns { stale: boolean, reason }.
 */
export async function isStale(rec, { ourSlot, platform = process.platform, hostname = os.hostname(), probe = probeSlot, running = pidRunning, identityOf = startIdentity, boot = bootId } = {}) {
  if (!rec || typeof rec !== 'object') return { stale: false, reason: 'the lock file has no readable record' };
  if (rec.computer !== hostname) return { stale: false, reason: `it was written on another computer (${rec.computer ?? 'unknown'})` };
  if (!ourSlot) return { stale: false, reason: "we don't hold our own slot" };
  // The recorded slot is ours now: whoever recorded it no longer holds it.
  const slot = rec.pipe === ourSlot ? 'gone' : await probe(rec.pipe);
  if (slot !== 'gone') return { stale: false, reason: slot === 'held' ? 'its slot is still held' : "its slot couldn't be checked" };
  if (platform === 'linux') {
    const sameBoot = rec.boot && rec.boot === boot();
    if (sameBoot && running(rec.pid) && identityOf(rec.pid) === rec.startIdentity) return { stale: false, reason: `process ${rec.pid} is still running` };
  }
  return { stale: true, reason: 'its slot is gone' };
}

function readLock(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { missing: true };
    return { unreadable: e.message };
  }
  if (!text.trim()) return { unreadable: 'it is empty' };
  try {
    const rec = JSON.parse(text);
    if (!rec || typeof rec !== 'object' || typeof rec.token !== 'string') return { unreadable: 'it has no valid record' };
    return { rec, text };
  } catch {
    return { unreadable: "it isn't valid JSON" };
  }
}

/** Creates the lock file atomically; false if someone else created it first. */
function createLock(file, rec, { link = fs.linkSync } = {}) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const text = `${JSON.stringify(rec, null, 2)}\n`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    link(tmp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes(e.code)) throw e;
    // No hard links here: exclusive create instead.
    try {
      const f = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(f, text);
        fs.fsyncSync(f);
      } finally {
        fs.closeSync(f);
      }
      return true;
    } catch (e2) {
      if (e2.code === 'EEXIST') return false;
      throw e2;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Takes the data folder: its OS slot and data/alex-bot.lock. Throws LockRefusedError (nothing is
 * changed) when another copy holds it, or when the lock file can't be trusted.
 * Returns { release(), rec }.
 */
export async function acquireFolderLock(dataDir, { version = '', platform = process.platform, hostname = os.hostname(), log = console, deps = {} } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  const pipe = slotName('folder', fs.realpathSync(path.resolve(dataDir)), { platform }); // the real folder, however it was named
  let server;
  try {
    server = await (deps.acquire ?? acquireSlot)(pipe, { platform });
  } catch (e) {
    if (e.code === 'SLOT_HELD') throw new LockRefusedError('Another Alex Bot is already running with this data folder on this computer. Close it first (⏻ in its app, or stop its service).', { reason: 'folder-in-use' });
    throw e;
  }
  const close = () => new Promise((r) => server.close(() => r()));
  try {
    const rec = {
      computer: hostname,
      pid: process.pid,
      startIdentity: platform === 'linux' ? (deps.identityOf ?? startIdentity)(process.pid) : null,
      boot: platform === 'linux' ? (deps.boot ?? bootId)() : null,
      token: crypto.randomBytes(16).toString('hex'),
      pipe,
      version,
      since: new Date().toISOString(),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = readLock(file);
      if (cur.unreadable) {
        throw new LockRefusedError(`The lock file data/${LOCK_FILE} can't be read (${cur.unreadable}). It was kept as it is. If no other Alex Bot uses this folder, move that file away, then start again.`, { reason: 'lock-unreadable' });
      }
      if (!cur.missing) {
        const verdict = await isStale(cur.rec, { ourSlot: pipe, platform, hostname, ...(deps.isStale ?? {}) });
        if (!verdict.stale) {
          throw new LockRefusedError(`Another Alex Bot seems to use this data folder (data/${LOCK_FILE}: ${verdict.reason}). Nothing was changed. Close the other copy first.`, { reason: 'lock-held', holder: { computer: cur.rec.computer, pid: cur.rec.pid } });
        }
        // Remove the stale file only if it is still exactly what we checked.
        if (fs.readFileSync(file, 'utf8') !== cur.text) continue;
        fs.rmSync(file);
        log.warn(`Replaced a stale lock file (data/${LOCK_FILE}, pid ${cur.rec.pid}: ${verdict.reason})`);
      }
      if (createLock(file, rec, { link: deps.link ?? fs.linkSync })) {
        let released = false;
        return {
          rec,
          file,
          async release() {
            if (released) return;
            released = true;
            const now = readLock(file);
            if (now.rec?.token === rec.token) fs.rmSync(file, { force: true });
            await close();
          },
        };
      }
    }
    throw new LockRefusedError('Another Alex Bot started with this data folder at the same moment. Nothing was changed. Close the other copy first.', { reason: 'lock-race' });
  } catch (e) {
    await close();
    throw e;
  }
}

/** Takes the bot wallet's slot on this computer. Throws LockRefusedError when another copy uses it. */
export async function acquireWalletLock(address, { platform = process.platform, deps = {} } = {}) {
  const pipe = slotName('wallet', address, { platform });
  try {
    const server = await (deps.acquire ?? acquireSlot)(pipe, { platform });
    let released = false;
    return {
      pipe,
      release: () => (released ? Promise.resolve() : ((released = true), new Promise((r) => server.close(() => r())))),
    };
  } catch (e) {
    if (e.code === 'SLOT_HELD') throw new LockRefusedError('Another Alex Bot on this computer is already using this bot wallet (from another folder). Two copies must never use the same wallet. Close the other copy first.', { reason: 'wallet-in-use' });
    throw e;
  }
}
