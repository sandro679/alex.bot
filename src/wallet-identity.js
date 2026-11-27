// R1.3 safety state: the global live lock, blocked exits and their alerts, wallet identity,
// identity holds, permanent sale-lock markers and the malformed-entry quarantine.
//
// The live lock is a constant in this file. Until R4 (live-sale safety) it refuses every live
// buy, every live sale, switching to live mode and every real liveSwap. Nothing can change it:
// not a setting, an environment variable, a file, a backup, a command, the dashboard or the AI.
//
// This module is the ONLY code that writes state.walletIdentity, state.walletHold,
// state.walletRecovery (blocked exits, alert settings, mute buttons, markers) and
// state.quarantine (a source scan in the tests enforces this). It never writes positions,
// except moving malformed live entries into the quarantine.

import crypto from 'node:crypto';
import fs from 'node:fs';
import * as b58 from './base58.js';

export const LIVE_LOCK = true;

export const SALE_REFUSAL = 'The bot will not sell live positions while the safety lock is active. No sale was attempted.';
export const SWITCH_REFUSAL = 'Live mode stays off while the safety lock is active. Nothing was changed.';
export const BUY_REFUSAL = 'The bot will not buy with real money while the safety lock is active. Nothing was bought.';
export const LOCK_BANNER = 'Live trading is locked by the safety lock: live positions are watched, not bought or sold.';

/** The refusal for switching to `mode`, or null if allowed. setMode('live') calls this first. */
export function liveSwitchRefusal(mode) {
  return mode === 'live' && LIVE_LOCK ? SWITCH_REFUSAL : null;
}

/** True when this mode's trading is locked (live, until R4). */
export function liveLocked(mode) {
  return mode === 'live' && LIVE_LOCK;
}

const DAY = 24 * 60 * 60 * 1000;
const MAX_BLOCKED = 500;
const MAX_COPIED_PER_COIN = 20;
const BUTTON_KEEP_MS = 7 * DAY;
const MAX_BUTTONS = 200;

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** The R1.3 records in the state, created on first use (only this module writes them). */
export function recovery(data) {
  if (!isObj(data.walletRecovery)) data.walletRecovery = {};
  const r = data.walletRecovery;
  if (!isObj(r.positions)) r.positions = {};
  if (!Array.isArray(r.blockedExits)) r.blockedExits = [];
  if (!isObj(r.overflow)) r.overflow = {};
  if (!isObj(r.lastAlert)) r.lastAlert = {};
  if (!Array.isArray(r.markers)) r.markers = [];
  if (!isObj(r.buttons)) r.buttons = {};
  return r;
}

const samePosition = (a, b) => !!a && !!b && a.openedAt === b.openedAt && (a.buyTx ?? null) === (b.buyTx ?? null);

/** Is alerting muted for this exact live position? */
export function alertsMuted(data, pos) {
  const p = data.walletRecovery?.positions?.[pos.mint];
  return !!p && p.alerts === 'muted' && samePosition(p, pos);
}

/**
 * Records a live sale that the lock refused. One record per event: per trader sale (copied), per
 * coin and kind (automatic checks repeat every 20 s / 3 min), per coin and source (manual).
 * Returns { record, isNew, alert } — alert: whether to tell the owner now.
 */
export function recordBlockedExit(data, { mint, symbol = null, kind, traderSig = null, source = null, fraction = 1, reason = '', openedAt = null, buyTx = null, pos = null }, now) {
  const r = recovery(data);
  const event = kind === 'copied' ? traderSig : kind === 'manual' ? source ?? 'manual' : null;
  const key = `${kind}|${mint}|${openedAt ?? ''}|${event ?? ''}`;
  let record = r.blockedExits.find((x) => x.key === key);
  let isNew = false;
  if (record) {
    record.lastAt = now;
    record.count = (record.count ?? 1) + 1;
    record.lastReason = reason;
  } else {
    const copiedForCoin = kind === 'copied' ? r.blockedExits.filter((x) => x.kind === 'copied' && x.mint === mint).length : 0;
    if (r.blockedExits.length >= MAX_BLOCKED || copiedForCoin >= MAX_COPIED_PER_COIN) {
      const k = `${kind}|${mint}`;
      r.overflow[k] = (r.overflow[k] ?? 0) + 1;
    } else {
      record = { key, id: crypto.randomBytes(6).toString('base64url'), mode: 'live', mint, symbol, kind, event, fraction, openedAt, buyTx, firstAt: now, lastAt: now, count: 1, firstReason: reason, lastReason: reason };
      r.blockedExits.push(record);
      isNew = true;
    }
  }
  // Alerts: a manual attempt is answered directly (no alert). Muted positions: none.
  let alert = false;
  if (kind !== 'manual' && !(pos && alertsMuted(data, pos))) {
    const k = `${mint}|${kind}`;
    if (kind === 'copied' && isNew) alert = true; // every new trader sale, once
    else if (kind !== 'copied' && !(now - (r.lastAlert[k] ?? 0) < DAY)) alert = true; // once per kind per coin per 24 h
    if (alert) r.lastAlert[k] = now;
  }
  return { record, isNew, alert };
}

/** The alert text for a blocked exit. */
export function blockedExitAlert(coinHtml, condition) {
  return `⚠️ ${coinHtml} (live): ${condition}. ${SALE_REFUSAL}`;
}

/** A one-time mute/unmute button bound to this exact live position. Returns its id. */
export function alertButton(data, pos, action, now) {
  const r = recovery(data);
  const keep = Object.entries(r.buttons)
    .filter(([, b]) => b && now - b.at < BUTTON_KEEP_MS)
    .sort((a, b) => a[1].at - b[1].at)
    .slice(-(MAX_BUTTONS - 1));
  const id = crypto.randomBytes(6).toString('base64url');
  r.buttons = Object.fromEntries([...keep, [id, { action, mode: 'live', mint: pos.mint, openedAt: pos.openedAt ?? null, buyTx: pos.buyTx ?? null, at: now }]]);
  return id;
}

/**
 * A mute/unmute tap. Works once, only for the exact position it was made for (same coin,
 * openedAt and buyTx), and never touches the position itself or any sale.
 */
export function useAlertButton(data, id, livePos, now) {
  const r = recovery(data);
  const b = r.buttons[id];
  if (!b || now - b.at >= BUTTON_KEEP_MS) return { ok: false, text: 'This button has expired. Nothing was changed.' };
  if (b.usedAt) return { ok: false, text: 'This button was already used. Nothing was changed.' };
  if (!livePos || !samePosition(b, livePos)) return { ok: false, text: 'That position is closed or was bought again since this button was made. Nothing was changed.' };
  b.usedAt = now;
  r.positions[b.mint] = { openedAt: b.openedAt, buyTx: b.buyTx, alerts: b.action === 'mute' ? 'muted' : 'watching', at: now };
  return { ok: true, action: b.action, mint: b.mint };
}

// ---------------------------------------------------------------- wallet identity and holds

const isAddress = (a) => {
  if (typeof a !== 'string' || a.length < 32 || a.length > 44) return false;
  try {
    return b58.decode(a).length === 32;
  } catch {
    return false;
  }
};

/** A live position entry the bot can work with safely. */
export function validLiveEntry(key, e) {
  if (!isAddress(key) || !isObj(e)) return false;
  if (e.mint !== key) return false;
  if (typeof e.amount !== 'string' || !/^\d+$/.test(e.amount)) return false;
  if (!Number.isInteger(e.decimals) || e.decimals < 0 || e.decimals > 255) return false;
  if (typeof e.costSol !== 'number' || !Number.isFinite(e.costSol) || e.costSol < 0) return false;
  if (typeof e.openedAt !== 'number' || !Number.isFinite(e.openedAt)) return false;
  if (!(e.buyTx == null || typeof e.buyTx === 'string')) return false;
  return true;
}

/** Keys of malformed live entries (the structure itself was checked when loading). */
export function findMalformedLive(data) {
  const live = data.positions?.live ?? {};
  return Object.keys(live).filter((k) => !validLiveEntry(k, live[k]));
}

const validRecord = (rec) => isObj(rec) && rec.v === 1 && isAddress(rec.address) && typeof rec.since === 'number' && Number.isFinite(rec.since);
const markerKey = (m) => `${m.mint}|${m.openedAt ?? ''}|${m.buyTx ?? ''}`;

const HOLD_TEXT = {
  'malformed-identity': 'the saved wallet-identity record is damaged',
  'new-wallet': 'a new bot wallet was created at this start, but there are live positions',
  mismatch: 'the bot wallet is not the one the live positions were bought with',
  unproven: "the live positions were recorded before Alex Bot kept the buying wallet, so it can't be checked yet",
  'malformed-positions': 'some saved live positions were damaged; the exact original was preserved',
  'marker-file-unreadable': 'the sale-lock record file could not be read',
};
export const holdText = (kind) => HOLD_TEXT[kind] ?? kind;

/**
 * Checks the loaded bot wallet against the live positions at start (before anything trades).
 * Sets or clears the identity hold (status only: the live lock already blocks all live trading)
 * and adds a permanent marker for every live position present while a hold is set.
 * `fileMarkers`: markers read from data/sale-locks.jsonl ({ ok, entries, error }).
 * Returns { hold, newMarkers, lifted }.
 */
export function classifyIdentity({ data, address, created = false, now, fileMarkers = { ok: true, entries: [] } }) {
  const r = recovery(data);
  const live = data.positions?.live ?? {};
  const positions = Object.values(live);
  const rec = data.walletIdentity;
  const reasons = [];
  if (positions.length) {
    if (rec !== undefined && rec !== null && !validRecord(rec)) reasons.push('malformed-identity');
    if (created) reasons.push('new-wallet');
    if (validRecord(rec) && rec.address !== address) reasons.push('mismatch');
    if (positions.some((p) => p.buyWallet && p.buyWallet !== address) && !reasons.includes('mismatch')) reasons.push('mismatch');
    if (positions.some((p) => !p.buyWallet)) reasons.push('unproven');
  }
  if (data.quarantine?.batches?.length) reasons.push('malformed-positions');
  if (!fileMarkers.ok && positions.length) reasons.push('marker-file-unreadable');

  // The permanent markers: the union of the state's and the file's (an old backup can't remove one).
  const known = new Set(r.markers.map(markerKey));
  for (const m of fileMarkers.ok ? fileMarkers.entries : []) {
    if (!known.has(markerKey(m))) {
      r.markers.push(m);
      known.add(markerKey(m));
    }
  }

  // The identity record: only updated when there is nothing to protect.
  if (!positions.length && !data.quarantine?.batches?.length) {
    if (!validRecord(rec) || rec.address !== address) {
      const previous = [...(validRecord(rec) && Array.isArray(rec.previous) ? rec.previous : []), ...(rec != null ? [{ record: validRecord(rec) ? { address: rec.address, since: rec.since, how: rec.how } : rec, replacedAt: now }] : [])].slice(-10);
      data.walletIdentity = { v: 1, address, since: now, how: 'no-live-positions', ...(previous.length ? { previous } : {}) };
    }
  }

  const newMarkers = [];
  let lifted = false;
  const before = data.walletHold;
  if (reasons.length) {
    const sameKind = isObj(before) && JSON.stringify(before.reasons) === JSON.stringify(reasons);
    data.walletHold = {
      v: 1,
      kind: reasons[0],
      reasons,
      since: sameKind ? before.since : now,
      checkedAt: now,
      address,
      recordedAddress: validRecord(rec) ? rec.address : null,
      livePositions: Object.keys(live),
      diag: sameKind && isObj(before.diag) ? before.diag : {},
      ...(fileMarkers.ok ? {} : { markerFileError: String(fileMarkers.error ?? 'unreadable') }),
    };
    const add = (m) => {
      if (known.has(markerKey(m))) return;
      known.add(markerKey(m));
      r.markers.push(m);
      newMarkers.push(m);
    };
    for (const p of positions) add({ mint: p.mint, openedAt: p.openedAt ?? null, buyTx: p.buyTx ?? null, reason: reasons[0], at: now });
    for (const b of data.quarantine?.batches ?? []) for (const k of Object.keys(b.live ?? {})) add({ mint: k, openedAt: b.live[k]?.openedAt ?? null, buyTx: null, reason: 'malformed-positions', at: now, quarantined: true });
  } else if (before !== undefined) {
    // Lifting a hold only changes this status. It never removes a marker, never unlocks a live
    // sale or buy, and never overrides the live lock.
    const hist = Array.isArray(data.walletHoldHistory) ? data.walletHoldHistory : [];
    data.walletHoldHistory = [...hist, { ...(isObj(before) ? { kind: before.kind, reasons: before.reasons, since: before.since } : { raw: before }), liftedAt: now }].slice(-20);
    delete data.walletHold;
    lifted = true;
  }
  return { hold: data.walletHold ?? null, newMarkers, lifted };
}

/** Markers whose position is no longer in the live book (removed by another program?). Never cleared. */
export function orphanedMarkers(data) {
  const live = data.positions?.live ?? {};
  return (data.walletRecovery?.markers ?? []).filter((m) => !m.quarantined && !(live[m.mint] && live[m.mint].openedAt === m.openedAt));
}

// ---------------------------------------------------------------- data/sale-locks.jsonl (append-only)

/** Reads the marker file. A missing file is fine (empty); anything unreadable is reported, never repaired. */
export function readMarkerFile(file, { ops = fs } = {}) {
  if (!ops.existsSync(file)) return { ok: true, entries: [], missing: true };
  let text;
  try {
    text = ops.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, entries: [], error: e.message };
  }
  const entries = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '' && i === lines.length - 1) continue;
    try {
      const m = JSON.parse(line);
      if (!isObj(m) || typeof m.mint !== 'string') throw new Error('not a marker');
      entries.push(m);
    } catch (e) {
      return { ok: false, entries: [], error: `line ${i + 1}: ${e.message}` };
    }
  }
  return { ok: true, entries };
}

/** Appends markers (one JSON line each) and forces them onto the disk. Never rewrites the file. */
export function appendMarkers(file, markers, { ops = fs } = {}) {
  if (!markers.length) return;
  const fd = ops.openSync(file, 'a');
  try {
    ops.writeSync(fd, markers.map((m) => JSON.stringify(m)).join('\n') + '\n');
    ops.fsyncSync(fd);
  } finally {
    ops.closeSync(fd);
  }
}

// ---------------------------------------------------------------- diagnostics (never lift a hold)

/**
 * Classifies one finalized getTransaction answer for a held live position. Diagnostic only: the
 * result can name likely original wallets, but no result ever lifts a hold (R1.3 can't prove a
 * purchase; that is R4).
 */
export function classifyBuyTx(tx, address) {
  if (tx == null) return { result: 'unavailable', why: 'not found at finalized' };
  const keys = tx?.transaction?.message?.accountKeys;
  if (!Array.isArray(keys) || !Array.isArray(tx?.transaction?.signatures) || !isObj(tx.meta)) return { result: 'unavailable', why: 'incomplete response' };
  if (!keys.every((k) => isObj(k) && typeof k.pubkey === 'string' && typeof k.signer === 'boolean')) return { result: 'ambiguous', why: 'account list without signer information' };
  const signers = keys.filter((k) => k.signer).map((k) => k.pubkey);
  if (signers.length !== tx.transaction.signatures.length) return { result: 'ambiguous', why: 'signer count does not match the signatures' };
  if (signers.includes(address)) return { result: 'consistent-unproven', signers, why: "this wallet signed it, but R1.3 can't prove the purchase" };
  return { result: 'mismatch', signers, why: 'this wallet did not sign it' };
}

const RETRY_MS = [30_000, 60_000, 120_000, 300_000];
const MAX_RETRY_MS = 3_600_000;

export class IdentityDiagnostics {
  constructor({ store, rpc, address, log = console, now = () => Date.now(), concurrency = 3, retryMs = RETRY_MS, maxRetryMs = MAX_RETRY_MS }) {
    Object.assign(this, { store, rpc, address, log, now, concurrency, retryMs, maxRetryMs });
    this.timer = null;
    this.stopped = false;
    this.backoffFactor = 1;
  }

  pending() {
    const hold = this.store.data.walletHold;
    if (!isObj(hold)) return [];
    const live = this.store.data.positions?.live ?? {};
    return Object.values(live).filter((p) => {
      if (typeof p.buyTx !== 'string' || !p.buyTx) return false;
      const d = hold.diag?.[p.mint];
      if (d && d.buyTx === p.buyTx && d.result !== 'unavailable') return false;
      return !(d && d.nextAt && d.nextAt > this.now());
    });
  }

  async round() {
    if (this.stopped) return;
    const hold = this.store.data.walletHold;
    if (!isObj(hold)) return;
    if (!isObj(hold.diag)) hold.diag = {};
    const queue = this.pending();
    let rateLimited = false;
    const one = async (p) => {
      const prev = hold.diag[p.mint]?.buyTx === p.buyTx ? hold.diag[p.mint] : null;
      const attempts = (prev?.attempts ?? 0) + 1;
      let c;
      try {
        c = classifyBuyTx(await this.rpc.getTransaction(p.buyTx, { commitment: 'finalized' }), this.address);
      } catch (e) {
        if (e.code === 429) rateLimited = true;
        c = { result: 'unavailable', why: e.message };
      }
      const delay = Math.min(this.maxRetryMs, (this.retryMs[Math.min(attempts - 1, this.retryMs.length - 1)] ?? this.maxRetryMs) * this.backoffFactor * (attempts > this.retryMs.length ? 2 ** (attempts - this.retryMs.length) : 1));
      hold.diag[p.mint] = { buyTx: p.buyTx, ...c, attempts, at: this.now(), ...(c.result === 'unavailable' ? { nextAt: this.now() + delay } : {}) };
    };
    for (let i = 0; i < queue.length && !this.stopped; i += this.concurrency) {
      await Promise.all(queue.slice(i, i + this.concurrency).map(one));
      if (rateLimited) break;
    }
    this.backoffFactor = rateLimited ? Math.min(64, this.backoffFactor * 2) : 1;
    // Likely original wallets, for a mismatch: signers seen in every buy checked, except this one.
    const sets = Object.values(hold.diag).filter((d) => d.result === 'mismatch').map((d) => d.signers.filter((s) => s !== this.address));
    if (sets.length) {
      const common = sets.reduce((a, s) => a.filter((x) => s.includes(x)));
      hold.candidates = common.length ? { wallets: common, certain: common.length === 1 } : { wallets: [...new Set(sets.flat())], certain: false };
    }
    this.store.save();
    this.schedule();
  }

  schedule() {
    if (this.stopped) return;
    const hold = this.store.data.walletHold;
    if (!isObj(hold)) return;
    const next = Object.values(hold.diag ?? {}).filter((d) => d.result === 'unavailable' && d.nextAt).map((d) => d.nextAt);
    if (!next.length && !this.pending().length) return;
    const wait = Math.max(1000, (next.length ? Math.min(...next) : this.now()) - this.now());
    this.timer = setTimeout(() => this.round().catch((e) => this.log.warn(`wallet check: ${e.message}`)), wait);
    this.timer.unref?.();
  }

  start() {
    this.round().catch((e) => this.log.warn(`wallet check: ${e.message}`));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

// ---------------------------------------------------------------- the malformed-entry quarantine

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Does this embedded original decode to exactly these bytes (and match its own hash and size)? */
export function embeddedMatches(original, bytes) {
  if (!isObj(original) || typeof original.base64 !== 'string') return false;
  const decoded = Buffer.from(original.base64, 'base64');
  return decoded.equals(bytes) && original.sha256 === sha256(bytes) && original.size === bytes.length && sha256(decoded) === original.sha256;
}

/**
 * Moves malformed live entries into state.quarantine, with the exact original bytes embedded
 * ({ base64, sha256, size }) next to the external preserved file's name and hash. Verifies the
 * embedded copy before returning (also after a JSON round trip). The parsed entries are only a
 * convenience copy: JSON.parse keeps the last of duplicate keys and loses digits past 2^53. The
 * original bytes are the authoritative record.
 */
export function quarantineMalformed(data, keys, { preserved, original, now }) {
  const embedded = { base64: original.toString('base64'), sha256: sha256(original), size: original.length };
  if (!embeddedMatches(embedded, original) || preserved.sha256 !== embedded.sha256 || preserved.size !== embedded.size) return { ok: false, error: 'the embedded copy does not match the original' };
  const live = data.positions.live;
  const batch = {
    since: now,
    file: preserved.file,
    sha256: preserved.sha256,
    size: preserved.size,
    original: embedded,
    live: Object.fromEntries(keys.map((k) => [k, live[k]])),
    note: 'Parsed convenience copy only (JSON keeps the last of duplicate keys and loses digits past 2^53). The exact original is the preserved file and original.base64.',
  };
  const roundTrip = JSON.parse(JSON.stringify(batch));
  if (!embeddedMatches(roundTrip.original, original)) return { ok: false, error: 'the embedded copy changed in a JSON round trip' };
  if (!isObj(data.quarantine)) data.quarantine = { v: 1, batches: [] };
  if (!Array.isArray(data.quarantine.batches)) data.quarantine.batches = [];
  data.quarantine.batches.push(batch);
  for (const k of keys) delete live[k];
  return { ok: true, batch };
}

/** Read-only summary for the dashboard and /status. */
export function safetyStatus(data) {
  const r = data.walletRecovery ?? {};
  const hold = isObj(data.walletHold) ? data.walletHold : null;
  const blocked = Array.isArray(r.blockedExits) ? r.blockedExits : [];
  const byKind = {};
  for (const b of blocked) byKind[b.kind] = (byKind[b.kind] ?? 0) + (b.count ?? 1);
  return {
    liveLock: LIVE_LOCK,
    banner: LOCK_BANNER,
    hold: hold ? { kind: hold.kind, reasons: hold.reasons, text: holdText(hold.kind), since: hold.since, livePositions: hold.livePositions?.length ?? 0, candidates: hold.candidates ?? null, checks: Object.fromEntries(Object.entries(hold.diag ?? {}).map(([m, d]) => [m, { result: d.result, attempts: d.attempts, at: d.at }])) } : null,
    markers: Array.isArray(r.markers) ? r.markers.length : 0,
    orphanedMarkers: orphanedMarkers(data).length,
    blockedExits: { total: blocked.length, byKind },
    muted: Object.entries(r.positions ?? {}).filter(([, p]) => p.alerts === 'muted').map(([m]) => m),
    quarantine: data.quarantine?.batches?.length ? data.quarantine.batches.map((b) => ({ since: b.since, file: b.file, sha256: b.sha256, size: b.size, entries: Object.keys(b.live ?? {}).length })) : null,
  };
}
