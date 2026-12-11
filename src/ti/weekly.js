// Trader Intelligence: weekly snapshots in data/ti/weeks/YYYY-Www.json.
// Each is written once (a temp file hard-linked into place, which fails if the week already exists),
// carries a SHA-256 checksum of its contents, and is never rewritten. A damaged one is copied aside
// once and kept; it is reported, never repaired or estimated.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_RE = /^\d{4}-W\d{2}$/;
const FILE_RE = /^(\d{4}-W\d{2})\.json$/;
export const LATE_MS = 60 * 60_000; // a snapshot taken later than this after the cut-off has no prices
const BEST_WEEK_SHARE = 0.6; // one week making this much of the total: the result rests on that week
export const MIN_WEEKS = 4;

const weeksDir = (dir) => path.join(dir, 'weeks');
const checksum = (body) => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

function fileFor(dir, key) {
  if (!KEY_RE.test(String(key))) throw new Error(`not a week: ${key}`);
  return path.join(weeksDir(dir), `${key}.json`);
}

/** Saves the week if it isn't saved yet. { written, file }; an existing week is left as it is. */
export function writeSnapshot(dir, key, body) {
  const file = fileFor(dir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...body, checksum: checksum(body) }), { flag: 'wx' });
  try {
    fs.linkSync(tmp, file); // atomic, and fails with EEXIST: never rewritten
    return { written: true, file };
  } catch (e) {
    if (e.code === 'EEXIST') return { written: false, file };
    throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** { snap } for a sound week, { corrupt: true } for a damaged one (copied aside once), null if missing. */
export function readSnapshot(dir, key) {
  const file = fileFor(dir, key);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const { checksum: sum, ...body } = JSON.parse(text);
    if (sum === checksum(body)) return { snap: body };
  } catch {
    // unreadable JSON: damaged
  }
  try {
    const aside = fs.readdirSync(path.dirname(file)).some((f) => f.startsWith(`${key}.json.unreadable`));
    if (!aside) fs.copyFileSync(file, `${file}.unreadable-${Date.now()}`, fs.constants.COPYFILE_EXCL);
  } catch {
    // the copy is a courtesy; the damaged file itself is never touched
  }
  return { corrupt: true };
}

/** The saved weeks, oldest first. */
export function listWeeks(dir) {
  try {
    return fs
      .readdirSync(weeksDir(dir))
      .map((f) => FILE_RE.exec(f)?.[1])
      .filter(Boolean)
      .sort();
  } catch {
    return [];
  }
}

/** The last `n` sound snapshots, oldest first. */
export function recentSnapshots(dir, n = 12) {
  return listWeeks(dir)
    .slice(-n)
    .map((k) => readSnapshot(dir, k)?.snap)
    .filter(Boolean);
}

/**
 * Consistency from weekly results: the share of positive complete weeks (null below 4 weeks),
 * halved when the best week makes ≥ 60% of a positive total.
 */
export function weeklyConsistency(snaps, wallet) {
  const nets = [];
  for (const s of snaps) {
    const t = s.traders?.find((x) => x.wallet === wallet);
    if (t?.complete && Number.isFinite(t.observed?.netSol)) nets.push(t.observed.netSol);
  }
  if (nets.length < MIN_WEEKS) return null;
  const share = nets.filter((n) => n > 0).length / nets.length;
  const total = nets.reduce((a, b) => a + b, 0);
  const bestShare = total > 0 ? Math.max(...nets) / total : 0;
  return bestShare >= BEST_WEEK_SHARE ? share / 2 : share;
}
