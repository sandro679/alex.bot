// Saves the bot's memory (wallets, positions, results) to data/state.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RENAME_RETRIES = 5; // Windows: antivirus, the search indexer or OneDrive can hold the file for a moment
const RENAME_WAIT_MS = 20;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Writes `text` to `file` so that a crash or a power cut leaves either the old file or the new one,
 * never a broken one: write a temp file, force it onto the disk (fsync), then rename it over the old
 * file, then (Linux / macOS) force the folder entry onto the disk too. Throws if any step fails; the
 * old file is then unchanged.
 */
export function writeFileDurable(file, text, { platform = process.platform } = {}) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      break;
    } catch (e) {
      if (i < RENAME_RETRIES && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        sleepSync(RENAME_WAIT_MS);
        continue;
      }
      throw e;
    }
  }
  // Windows can't open a folder for this; there the rename is recorded by the file system's journal.
  if (platform !== 'win32') {
    let dir = null;
    try {
      dir = fs.openSync(path.dirname(file), 'r');
      fs.fsyncSync(dir);
    } catch {
      // some file systems don't support it; the file itself is already on the disk
    } finally {
      if (dir !== null) fs.closeSync(dir);
    }
  }
}

/** sha256 and size of some bytes (the writer check). */
export function fingerprint(bytes) {
  return { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

const emptyStats = () => ({ realizedSol: 0, wins: 0, losses: 0, buys: 0, sells: 0, skipped: 0 });

export function defaultState() {
  return {
    version: 1,
    mode: 'practice',
    paused: false,
    overrides: {},
    wallets: {},
    positions: { practice: {}, live: {} },
    history: [],
    skips: [], // buys the bot chose not to copy, and why
    daily: { date: '', spent: { practice: 0, live: 0 }, pnl: { practice: 0, live: 0 }, notified: {} },
    stats: { practice: emptyStats(), live: emptyStats() },
    walletStats: { practice: {}, live: {} }, // per copied wallet: how copying them went
    trips: { practice: [], live: [] }, // finished coins: the bot's result next to the trader's own
    telegram: { handled: [], open: null }, // command log: handled Telegram commands, and the one running (telegram.js)
  };
}

function merge(base, saved) {
  const out = { ...base, ...saved };
  out.positions = { ...base.positions, ...(saved.positions ?? {}) };
  if (!Array.isArray(out.skips)) out.skips = [];
  out.trips = { practice: Array.isArray(saved.trips?.practice) ? saved.trips.practice : [], live: Array.isArray(saved.trips?.live) ? saved.trips.live : [] };
  out.walletStats = { practice: { ...(saved.walletStats?.practice ?? {}) }, live: { ...(saved.walletStats?.live ?? {}) } };
  out.daily = { ...base.daily, ...(saved.daily ?? {}) };
  out.daily.spent = { ...base.daily.spent, ...(saved.daily?.spent ?? {}) };
  out.daily.pnl = { ...base.daily.pnl, ...(saved.daily?.pnl ?? {}) };
  out.stats = {
    practice: { ...emptyStats(), ...(saved.stats?.practice ?? {}) },
    live: { ...emptyStats(), ...(saved.stats?.live ?? {}) },
  };
  return out;
}

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** What a saved state can't be worked with safely (S4: the structure itself), or null. */
export function structureProblem(saved) {
  if (!isObj(saved)) return 'the file is not a JSON object';
  if (saved.positions === undefined) return null;
  if (!isObj(saved.positions)) return '"positions" is not an object';
  for (const mode of ['live', 'practice']) {
    const book = saved.positions[mode];
    if (book === undefined) continue;
    if (!isObj(book)) return `"positions.${mode}" is not an object`;
    // Damaged LIVE entries are set aside exactly (the quarantine); a damaged practice entry can't be.
    if (mode === 'practice' && Object.values(book).some((e) => !isObj(e))) return 'a practice position is not an object';
  }
  return null;
}

/** Files that may hold recoverable position data, next to a missing state.json. */
export function recoverableEvidence(dir, base = 'state.json') {
  const out = [];
  try {
    for (const f of fs.readdirSync(dir)) if (f.startsWith(`${base}.broken-`) || f.startsWith(`${base}.tmp`)) out.push(f);
  } catch {}
  try {
    for (const f of fs.readdirSync(path.join(dir, 'backups'))) if (/^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)) out.push(`backups/${f}`);
  } catch {}
  try {
    for (const f of fs.readdirSync(path.join(dir, 'preserved'))) out.push(`preserved/${f}`);
  } catch {}
  return out;
}

export class Store {
  constructor(file, { log = console } = {}) {
    this.file = file;
    this.log = log;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.loadWarnings = []; // R1.2: problems found while loading, reported in the startup notice
    this.safeStop = null; // R1.3: set when the saved state can't be trusted; then nothing is ever written
    this.originalBytes = null; // R1.3: state.json exactly as read (for the quarantine and the checked save)
    // R2: saves. A change counter: "unsaved" clears only after a save that started after the latest
    // change. A failing background save is retried and reported (not a crash); buys are blocked
    // meanwhile (trader). Before each save, state.json must still be what this copy last wrote or
    // read (the writer check); otherwise nothing is overwritten and trading stops. After stop()
    // nothing is written at all (L20).
    this.changeSeq = 0;
    this.savedThrough = 0;
    this.saving = false;
    this.followUp = false;
    this.saveFail = null; // { since, count, error }
    this.writerConflict = null; // { at, detail }
    this.recoveryReview = null; // R3: a restored state waits for your review: all trading stopped
    this.closed = false;
    this.lastWritten = null; // { sha256, size } of what this copy last wrote or read
    this.onSaveFailure = null;
    this.onSaveRecovered = null;
    this.onWriterConflict = null;
    this.data = this.load();
    if (this.originalBytes) this.lastWritten = fingerprint(this.originalBytes);
  }

  /** R2/R3: why all trading (buys and every sale) is stopped, or null. */
  get tradingStop() {
    if (this.writerConflict) return `${this.writerConflict.detail}; trading is stopped`;
    if (this.recoveryReview) return 'a restored state is waiting for your review on the dashboard; trading is stopped';
    return null;
  }

  /** True while a change hasn't been written by a save that started after it. */
  get unsaved() {
    return this.changeSeq > this.savedThrough;
  }

  /** R2 (L20): after this, nothing is written (a stopped copy can never overwrite the file). */
  close() {
    clearTimeout(this.timer);
    this.closed = true;
  }

  /**
   * R1.3 safe stop: no trading in either mode, and the bot never writes, renames or deletes a file
   * here (no saves, no backups). The original data stays exactly as it is.
   */
  enterSafeStop(reason, detail, evidence = []) {
    this.safeStop = { reason, detail, evidence, at: Date.now() };
    this.log.error(`Safe stop (${reason}): ${detail}. Nothing was changed or deleted; trading is stopped.`);
  }

  load() {
    if (!fs.existsSync(this.file)) {
      // S2: no state.json, but files that may hold the positions: never start an empty portfolio.
      const evidence = recoverableEvidence(path.dirname(this.file), path.basename(this.file));
      if (evidence.length) this.enterSafeStop('missing', `state.json is missing, but ${evidence.length} file(s) that may hold your positions exist (${evidence.slice(0, 3).join(', ')}${evidence.length > 3 ? ', …' : ''})`, evidence);
      return defaultState();
    }
    let bytes;
    try {
      bytes = fs.readFileSync(this.file);
    } catch (e) {
      this.enterSafeStop('unreadable', `state.json could not be read (${e.message})`);
      return defaultState();
    }
    this.originalBytes = bytes;
    let saved;
    try {
      saved = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      // S1: unreadable: kept exactly where it is (no rename, no copy over it).
      this.enterSafeStop('unreadable', `state.json is not readable (${e.message})`);
      return defaultState();
    }
    const problem = structureProblem(saved);
    if (problem) {
      this.enterSafeStop('malformed-structure', `state.json can't be used safely: ${problem}`);
      return defaultState();
    }
    return merge(defaultState(), saved);
  }

  /**
   * Keeps a copy of state.json for each day in data/backups (the last 7 days), in case the file
   * is ever damaged. Called when the bot starts and when a new day begins.
   */
  backup(day, keep = 7) {
    if (this.safeStop || this.recoveryReview) return; // R3: no backups or pruning during recovery or review
    try {
      if (!fs.existsSync(this.file) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      const dir = path.join(path.dirname(this.file), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, `state-${day}.json`);
      if (!fs.existsSync(target)) fs.copyFileSync(this.file, target);
      const old = fs.readdirSync(dir).filter((f) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -keep);
      for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
    } catch (e) {
      this.log.warn(`Backup of state.json failed: ${e.message}`);
    }
  }

  save() {
    clearTimeout(this.timer);
    if (this.safeStop || this.closed || this.writerConflict) return;
    this.changeSeq++;
    // A failing disk: retry less often (5 s, growing to 60 s) instead of every change.
    const delay = this.saveFail ? Math.min(60_000, 5_000 * 2 ** Math.min(4, this.saveFail.count - 1)) : 150;
    this.timer = setTimeout(() => this.backgroundSave(), delay);
    this.timer.unref?.();
  }

  /** A background save never throws (L2): a failure is recorded, reported and retried. */
  backgroundSave() {
    try {
      this.saveNow();
    } catch {
      // recorded by saveNow (saveFail / writerConflict); retried while it fails
      if (this.saveFail && !this.closed && !this.writerConflict && !this.safeStop) {
        this.timer = setTimeout(() => this.backgroundSave(), Math.min(60_000, 5_000 * 2 ** Math.min(4, this.saveFail.count - 1)));
        this.timer.unref?.();
      }
    }
  }

  /**
   * R2 writer check: state.json must still be exactly what this copy last wrote (or read at start).
   * Anything else (changed, created or deleted by another program): stop, overwrite nothing.
   */
  checkWriter() {
    let current = null;
    try {
      current = fs.readFileSync(this.file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // can't read it: that is a save failure, not a conflict
    }
    const now = current ? fingerprint(current) : null;
    const same = now && this.lastWritten ? now.sha256 === this.lastWritten.sha256 && now.size === this.lastWritten.size : now === this.lastWritten;
    if (same) return;
    const detail = !now ? 'state.json was deleted by another program' : this.lastWritten ? 'state.json was changed by another program' : 'state.json was created by another program';
    this.writerConflict = { at: Date.now(), detail };
    clearTimeout(this.timer);
    this.log.error(`${detail} while Alex Bot was running. It was not overwritten; trading is stopped.`);
    try {
      this.onWriterConflict?.(this.writerConflict);
    } catch (e) {
      this.log.error(`writer-conflict handler: ${e.message}`);
    }
    throw Object.assign(new Error(`${detail}; it was not overwritten`), { code: 'WRITER_CONFLICT' });
  }

  saveNow() {
    clearTimeout(this.timer);
    if (this.safeStop) throw new Error('safe stop: nothing is written');
    if (this.closed) throw new Error('the bot has stopped: nothing is written');
    if (this.writerConflict) throw Object.assign(new Error(`${this.writerConflict.detail}; it was not overwritten`), { code: 'WRITER_CONFLICT' });
    if (this.saving) {
      this.followUp = true; // one follow-up save once this one is done
      return;
    }
    this.saving = true;
    const startedAt = this.changeSeq;
    const prevSeq = this.data.saveSeq;
    try {
      this.checkWriter();
      this.data.saveSeq = (Number.isInteger(prevSeq) ? prevSeq : 0) + 1;
      const text = JSON.stringify(this.data, null, 2);
      writeFileDurable(this.file, text);
      this.lastWritten = fingerprint(Buffer.from(text));
      this.savedThrough = Math.max(this.savedThrough, startedAt);
      if (this.saveFail) {
        const was = this.saveFail;
        this.saveFail = null;
        this.log.info(`Saving works again (after ${was.count} failed attempt${was.count === 1 ? '' : 's'})`);
        try {
          this.onSaveRecovered?.(was);
        } catch (e) {
          this.log.error(`save-recovered handler: ${e.message}`);
        }
      }
    } catch (e) {
      if (this.data.saveSeq !== prevSeq) this.data.saveSeq = prevSeq;
      if (e.code !== 'WRITER_CONFLICT') {
        const first = !this.saveFail;
        this.saveFail = { since: this.saveFail?.since ?? Date.now(), count: (this.saveFail?.count ?? 0) + 1, error: e.message };
        this.log.error(`Could not save state.json (attempt ${this.saveFail.count}): ${e.message}`);
        if (first) {
          try {
            this.onSaveFailure?.(this.saveFail);
          } catch (h) {
            this.log.error(`save-failure handler: ${h.message}`);
          }
        }
      }
      throw e;
    } finally {
      this.saving = false;
      if (this.followUp && !this.closed && !this.writerConflict) {
        this.followUp = false;
        this.save();
      }
    }
  }

  /**
   * R1.3, the malformed-entry path only (7a–7d): write the new state to a uniquely named temp file
   * ('wx', fsync), then re-read state.json: only if it still has exactly the bytes read at start
   * (`expected`: same bytes, SHA-256 and size) is the temp file renamed over it. If it changed or is
   * gone, nothing is overwritten: our own temp file is removed and this throws (code STATE_CHANGED).
   * A change in the one-call gap between the re-read and the rename can't be detected by this check;
   * R1.3 does not prevent concurrent writers (the coexistence rule is mandatory; R2 adds locks).
   * `ops`, `rand`, `beforeCompare`, `platform`: for the tests.
   */
  saveNowChecked(expected, { ops = fs, rand = () => crypto.randomBytes(8).toString('hex'), beforeCompare = null, platform = process.platform } = {}) {
    clearTimeout(this.timer);
    if (this.safeStop) throw new Error('safe stop: nothing is written');
    const text = JSON.stringify(this.data, null, 2);
    const written = fingerprint(Buffer.from(text));
    let tmp = null;
    let fd = null;
    for (let i = 0; i < 5 && fd === null; i++) {
      tmp = `${this.file}.tmp-${process.pid}-${rand()}`;
      try {
        fd = ops.openSync(tmp, 'wx');
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    if (fd === null) throw new Error('could not create a temp file with a unique name');
    try {
      try {
        ops.writeFileSync(fd, text);
        ops.fsyncSync(fd);
      } finally {
        ops.closeSync(fd);
      }
      beforeCompare?.();
      let current = null;
      try {
        current = ops.readFileSync(this.file);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');
      if (!current || current.length !== expected.length || !current.equals(expected) || digest(current) !== digest(expected)) {
        throw Object.assign(new Error(current ? 'state.json was changed by another program while Alex Bot was starting' : 'state.json disappeared while Alex Bot was starting'), { code: 'STATE_CHANGED' });
      }
      for (let i = 0; ; i++) {
        try {
          ops.renameSync(tmp, this.file);
          tmp = null;
          this.lastWritten = written;
          break;
        } catch (e) {
          if (i < RENAME_RETRIES && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) sleepSync(RENAME_WAIT_MS);
          else throw e;
        }
      }
    } finally {
      if (tmp) {
        try {
          ops.unlinkSync(tmp); // only our own uniquely named temp file
        } catch {}
      }
    }
    if (platform !== 'win32') {
      let dir = null;
      try {
        dir = ops.openSync(path.dirname(this.file), 'r');
        ops.fsyncSync(dir);
      } catch {
        // as in writeFileDurable: the file itself is on the disk
      } finally {
        if (dir !== null) ops.closeSync(dir);
      }
    }
  }
}
