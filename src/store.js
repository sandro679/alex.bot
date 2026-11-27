// Saves the bot's memory (wallets, positions, results) to data/state.json.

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

export class Store {
  constructor(file, { log = console } = {}) {
    this.file = file;
    this.log = log;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.loadWarnings = []; // R1.2: problems found while loading, reported in the startup notice
    this.data = this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return defaultState();
    try {
      return merge(defaultState(), JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (e) {
      const backup = `${this.file}.broken-${Date.now()}`;
      fs.renameSync(this.file, backup);
      this.log.error(`state.json was unreadable (${e.message}); moved it to ${backup} and started fresh`);
      this.loadWarnings.push(`state.json could not be read, so I started with an empty state. The damaged file was kept as ${path.basename(backup)}.`);
      return defaultState();
    }
  }

  /**
   * Keeps a copy of state.json for each day in data/backups (the last 7 days), in case the file
   * is ever damaged. Called when the bot starts and when a new day begins.
   */
  backup(day, keep = 7) {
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
    this.timer = setTimeout(() => this.saveNow(), 150);
  }

  saveNow() {
    clearTimeout(this.timer);
    writeFileDurable(this.file, JSON.stringify(this.data, null, 2));
  }
}
