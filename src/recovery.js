// R3 (L3): recovering when state.json can't be used (accepted design, 26 Nov). Builds on R1.3's safe
// stop ("stop and preserve"):
//
// - The damaged state.json is copied and byte-verified (preserveOriginal), never renamed. If that copy
//   fails, recovery is read-only: candidates are listed, nothing can be restored here.
// - A missing state.json while backups, .broken, temp or preserved files exist means recovery, not a
//   fresh start.
// - Candidates (daily backups, .broken copies, temp files, preserved copies) are read only and
//   checked; you choose one on the dashboard. Restoring writes that file's exact bytes to state.json,
//   only if state.json is still exactly what recovery found (otherwise nothing changes), then reads it
//   back. A failed restore changes nothing (the damaged original is preserved either way).
// - After a restore, the bot starts with ALL trading stopped (no buys, no automatic exits, no manual
//   sales) until you finish the review on the dashboard; you are told positions aren't managed
//   meanwhile. No daily backups or pruning during recovery or review.
// - The wallet list shown during review is read from the chain only and labelled as the actual
//   wallet balances; it never creates positions or transactions.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { structureProblem, writeFileDurable, fingerprint } from './store.js';
import { preserveOriginal } from './preserve.js';

export const REVIEW_FILE = 'recovery-review.json';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** What a candidate file holds, read only. */
function describe(dataDir, rel) {
  const full = path.join(dataDir, rel);
  let bytes;
  try {
    bytes = fs.readFileSync(full);
  } catch (e) {
    return { file: rel, usable: false, problem: `can't be read (${e.code ?? e.message})` };
  }
  const base = { file: rel, size: bytes.length, sha256: sha(bytes), modified: fs.statSync(full).mtimeMs };
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { ...base, usable: false, problem: "isn't valid JSON" };
  }
  const problem = structureProblem(data);
  if (problem) return { ...base, usable: false, problem };
  const count = (m) => Object.keys(data.positions?.[m] ?? {}).length;
  const lastTrade = (data.history ?? []).reduce((t, h) => Math.max(t, Number(h?.t) || 0), 0) || null;
  return { ...base, usable: true, practice: count('practice'), live: count('live'), wallets: Object.keys(data.wallets ?? {}).length, saveSeq: Number.isInteger(data.saveSeq) ? data.saveSeq : null, lastTrade };
}

/** Every file that might hold the positions, newest first. Read only. */
export function listCandidates(dataDir, base = 'state.json') {
  const rels = [];
  const add = (dir, test) => {
    try {
      for (const f of fs.readdirSync(path.join(dataDir, dir))) if (test(f)) rels.push(dir ? `${dir}/${f}` : f);
    } catch {}
  };
  add('', (f) => f.startsWith(`${base}.broken-`) || (f.startsWith(`${base}.tmp`) && f !== `${base}.tmp`) || f === `${base}.tmp`);
  add('backups', (f) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(f));
  add('preserved', (f) => f.endsWith('.json'));
  return rels.map((r) => describe(dataDir, r)).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
}

/**
 * Starts recovery for a safe stop. Copies the damaged state.json first (byte-verified). Returns
 * { readOnly, preserved, current }: `current` = the fingerprint of state.json as found (or null if
 * missing), which a restore requires to be unchanged.
 */
export function beginRecovery(dataDir, { preserve = preserveOriginal } = {}) {
  const file = path.join(dataDir, 'state.json');
  let bytes = null;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    if (e.code !== 'ENOENT') return { readOnly: true, reason: `state.json can't be read (${e.code ?? e.message})`, current: null, unknownCurrent: true };
  }
  if (!bytes) return { readOnly: false, preserved: null, current: null };
  const pres = preserve({ dataDir, bytes });
  // W2: the step and the system error code, never a full path (no personal folder names on screen).
  if (!pres.ok) return { readOnly: true, reason: `the damaged state.json couldn't be copied safely into data/preserved/ (step: ${pres.step}; system error: ${pres.code ?? pres.error})`, current: fingerprint(bytes) };
  return { readOnly: false, preserved: pres.file, current: fingerprint(bytes) };
}

/**
 * Restores a candidate: its exact bytes become state.json, only if the candidate is still exactly
 * what was shown (sha256) and state.json is still exactly what recovery found. Writes the review
 * marker (all trading stays stopped until the review is finished). Throws (nothing changed) otherwise.
 */
export function restoreCandidate(dataDir, { rel, sha256, recovery, now = Date.now(), write = writeFileDurable }) {
  if (!recovery || recovery.readOnly) throw new Error('recovery is read-only here: restore a backup by hand');
  const listed = listCandidates(dataDir).find((c) => c.file === rel);
  if (!listed) throw new Error(`${rel} isn't a recovery candidate`);
  if (!listed.usable) throw new Error(`${rel} can't be used: ${listed.problem}`);
  if (listed.sha256 !== sha256) throw new Error(`${rel} changed since it was shown; nothing was restored`);
  const file = path.join(dataDir, 'state.json');
  let cur = null;
  try {
    cur = fingerprint(fs.readFileSync(file));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const same = cur && recovery.current ? cur.sha256 === recovery.current.sha256 && cur.size === recovery.current.size : cur === recovery.current;
  if (!same || recovery.unknownCurrent) throw new Error('state.json changed since recovery began; nothing was restored');
  const bytes = fs.readFileSync(path.join(dataDir, rel));
  if (sha(bytes) !== sha256) throw new Error(`${rel} changed while restoring; nothing was restored`);
  // The review marker first: if the restore then fails, the marker alone changes nothing (state.json
  // is still unusable, so the next start is a safe stop again); once state.json is restored, the
  // marker keeps all trading stopped until the review.
  const marker = { restoredFrom: rel, sha256, at: now, preserved: recovery.preserved ?? null };
  write(path.join(dataDir, REVIEW_FILE), `${JSON.stringify(marker, null, 2)}\n`);
  write(file, bytes);
  const back = fs.readFileSync(file);
  if (!back.equals(bytes)) throw new Error('state.json did not read back exactly after the restore');
  return marker;
}

/** The pending review (after a restore), or null. */
export function pendingReview(dataDir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dataDir, REVIEW_FILE), 'utf8'));
    return m && typeof m.restoredFrom === 'string' ? m : { restoredFrom: 'unknown', at: null, unreadable: true };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { restoredFrom: 'unknown', at: null, unreadable: true };
  }
}

/** Finishing the review: the marker is kept as a dated record (renamed), never deleted. */
export function finishReview(dataDir, { now = Date.now() } = {}) {
  const from = path.join(dataDir, REVIEW_FILE);
  if (!fs.existsSync(from)) return false;
  fs.renameSync(from, path.join(dataDir, `recovery-review.done-${now}.json`));
  return true;
}
