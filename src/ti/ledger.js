// Trader Intelligence: the append-only ledger in data/ti/ (never anywhere else).
// One JSON line per row, in monthly files ledger-YYYY-MM.jsonl (UTC month of the row's time):
//   { k: 'swap', t, w, sig, side, mint, amt, sol, fee, tip }  a copied trader's own swap (observed)
//   { k: 'bot',  t, w, side, mint, sol, pnl?, gap?, lag? }     the bot's practice copy of that trader
//   { k: 'beat', t }                                           the bot was watching (every 2 minutes)
// Kept 90 days (whole months are deleted), capped in size. A line that can't be read is skipped and
// counted, never "repaired". Nothing here touches state.json or trading.

import fs from 'node:fs';
import path from 'node:path';

const DAY = 86_400_000;
export const KEEP_DAYS = 90;
export const BEAT_MS = 2 * 60_000;
export const MAX_GAP_MS = 5 * 60_000;
const FILE_RE = /^ledger-(\d{4})-(\d{2})\.jsonl$/;

const month = (t) => new Date(t).toISOString().slice(0, 7);

export class Ledger {
  constructor(dir, { now = () => Date.now(), maxFileBytes = 64 * 1024 * 1024, log = null } = {}) {
    this.dir = dir;
    this.now = now;
    this.maxFileBytes = maxFileBytes;
    this.log = log;
    this.dropped = 0; // rows not written (size cap or a disk error)
    this.cache = new Map(); // file -> { size read so far, rows, bad }
  }

  file(t) {
    return path.join(this.dir, `ledger-${month(t)}.jsonl`);
  }

  /** Appends one row; false (and counted) if it was not written. Never throws. */
  append(row) {
    if (!row || typeof row.k !== 'string' || !Number.isFinite(row.t)) return false;
    const line = `${JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const f = this.file(row.t);
      let size = 0;
      try {
        size = fs.statSync(f).size;
      } catch {
        // a new month
      }
      if (size + Buffer.byteLength(line) > this.maxFileBytes) {
        this.dropped++;
        return false;
      }
      fs.appendFileSync(f, line);
      return true;
    } catch (e) {
      this.dropped++;
      this.log?.warn?.(`Trader Intelligence: could not write the ledger (${e.message})`);
      return false;
    }
  }

  files() {
    try {
      return fs.readdirSync(this.dir).filter((f) => FILE_RE.test(f)).sort();
    } catch {
      return [];
    }
  }

  /**
   * One month file's rows, parsing only what was appended since the last call (the files are
   * append-only). A last line without its newline is still being written: it waits for the next call.
   * A file that got shorter was replaced: it is read again from the start.
   */
  parsed(f) {
    const full = path.join(this.dir, f);
    const size = fs.statSync(full).size;
    let c = this.cache.get(f);
    if (!c || size < c.size) c = { size: 0, rows: [], bad: 0 };
    if (size > c.size) {
      const buf = Buffer.alloc(size - c.size);
      const fd = fs.openSync(full, 'r');
      try {
        fs.readSync(fd, buf, 0, buf.length, c.size);
      } finally {
        fs.closeSync(fd);
      }
      const last = buf.lastIndexOf(10);
      if (last >= 0) {
        for (const line of buf.toString('utf8', 0, last).split('\n')) {
          if (!line.trim()) continue;
          let r;
          try {
            r = JSON.parse(line);
          } catch {
            c.bad++;
            continue;
          }
          if (!r || typeof r !== 'object' || typeof r.k !== 'string' || !Number.isFinite(r.t)) c.bad++;
          else c.rows.push(r);
        }
        c.size += last + 1;
      }
    }
    this.cache.set(f, c);
    return c;
  }

  /** Rows with from ≤ t ≤ to, oldest first; `bad` counts lines that could not be read. Rows are shared: read-only. */
  read(from = 0, to = Infinity) {
    const rows = [];
    let bad = 0;
    const lo = Number.isFinite(from) ? month(Math.max(0, from)) : '0000-00';
    const hi = Number.isFinite(to) ? month(to) : '9999-99';
    const files = this.files();
    for (const k of this.cache.keys()) if (!files.includes(k)) this.cache.delete(k); // pruned or removed
    for (const f of files) {
      const [, y, m] = FILE_RE.exec(f);
      if (`${y}-${m}` < lo || `${y}-${m}` > hi) continue;
      let c;
      try {
        c = this.parsed(f);
      } catch {
        bad++;
        continue;
      }
      bad += c.bad;
      for (const r of c.rows) if (r.t >= from && r.t <= to) rows.push(r);
    }
    rows.sort((a, b) => a.t - b.t);
    return { rows, bad };
  }

  /** Deletes the monthly files whose whole month ended more than 90 days ago. Returns their names. */
  prune(keepDays = KEEP_DAYS) {
    const cutoff = this.now() - keepDays * DAY;
    const gone = [];
    for (const f of this.files()) {
      const [, y, m] = FILE_RE.exec(f);
      if (Date.UTC(Number(y), Number(m), 1) < cutoff) {
        try {
          fs.rmSync(path.join(this.dir, f));
          gone.push(f);
        } catch {
          // try again next time
        }
      }
    }
    return gone;
  }
}

/**
 * How much of [from, to] the bot was watching: beats up to MAX_GAP_MS apart count as watched (also
 * from the window start to a first beat, and from the last beat to the end, when that close).
 * Returns { share (0–1), coveredMs, gaps: [{ from, to }] } for every unwatched stretch.
 */
export function coverage(beats, from, to, { maxGapMs = MAX_GAP_MS } = {}) {
  const span = Math.max(0, to - from);
  const bs = beats.filter((t) => t >= from - maxGapMs && t <= to + maxGapMs).sort((a, b) => a - b);
  const gaps = [];
  let covered = 0;
  let cursor = from; // everything before it is decided
  const clip = (t) => Math.min(to, Math.max(from, t));
  for (const b of bs) {
    const at = clip(b);
    if (at - cursor <= maxGapMs) covered += at - cursor;
    else gaps.push({ from: cursor, to: at });
    cursor = Math.max(cursor, at);
  }
  if (to - cursor <= maxGapMs && bs.length) covered += to - cursor;
  else if (to > cursor) gaps.push({ from: cursor, to });
  return { share: span ? Math.min(1, covered / span) : 0, coveredMs: covered, gaps };
}
