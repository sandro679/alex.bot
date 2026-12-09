// "Sell all" as one operation (R1.3, decided with Alex on 30 Nov). Used by the dashboard's "Sell
// all", the panic button, the dashboard's and Telegram's AI-prepared "Sell all", Telegram's "Sell
// all" question and /sell all.
//
// - One operation at a time per mode, shared by all of them. A second request starts nothing: it
//   gets the running operation (its ID, where it came from, its progress). Kept in memory only:
//   after a restart there is no lock and no record (restart recovery is a separate, later design).
// - What is sold is fixed when you confirm: every position open then ("open-now"), or the positions a
//   question or AI answer listed that still match then ("bound"). Positions opened later are never
//   part of the operation; they are reported.
// - Each position is checked again right before its sale, and again inside sellPosition after any
//   sale of the same coin has finished (`expect`): a position that closed, or was bought again, is
//   never sold.
// - Outcomes: sold (a recorded sale), failed (only a confirmed practice failure: nothing happened),
//   unknown (anything not proven), alreadyClosed, reopened, notProcessed. The first unknown stops the
//   operation; nothing is ever retried automatically.
// - Only token amounts the bot recorded are reported: the amount at confirmation and the amount the
//   sale processed. Earlier sales of a position: the token amount was never recorded.
// Practice only in effect: live requests are refused by the safety lock before they get here, and
// this file refuses them again without selling anything.

import crypto from 'node:crypto';
import { liveLocked, SALE_REFUSAL } from './wallet-identity.js';

const registries = new WeakMap();
function registry(t) {
  let r = registries.get(t);
  if (!r) registries.set(t, (r = { active: new Map(), last: new Map(), byRequest: new Map() }));
  return r;
}

const identity = (p) => `${p.mint}|${p.openedAt}|${p.buyTx ?? ''}`;
const same = (c, p) => !!p && c.openedAt != null && Number(c.openedAt) === p.openedAt && (c.buyTx === undefined || (c.buyTx ?? null) === (p.buyTx ?? null));

export const EARLIER_SALES = 'token amount not recorded';

/** A plain coin name: $SYMBOL, or a shortened address. */
export function label(c) {
  return c.symbol ? `$${c.symbol}` : `${String(c.mint).slice(0, 4)}…${String(c.mint).slice(-4)}`;
}

/** A raw token amount (whole units as text) shown with the coin's decimals. */
export function fmtAmount(raw, decimals = 0) {
  const n = BigInt(raw);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const d = Number.isInteger(decimals) && decimals > 0 ? decimals : 0;
  const base = 10n ** BigInt(d);
  const whole = (a / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = d ? (a % base).toString().padStart(d, '0').replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** What a status request may see of an operation. */
export function viewOf(op) {
  if (!op) return null;
  const { id, requestId, mode, source, scope, state, startedAt, endedAt, total, done, report, message } = op;
  return { id, requestId, mode, source, scope, state, startedAt, endedAt: endedAt ?? null, total, done, ...(report ? { report } : {}), ...(message ? { message } : {}) };
}

/** The running operation for a mode, if any. */
export function activeSellAll(t, mode) {
  return viewOf(registry(t).active.get(mode));
}

/** The operation a request ID belongs to (running, or the last finished one of its mode), or the running one of a mode. */
export function sellAllStatus(t, { requestId = null, mode = null } = {}) {
  const r = registry(t);
  if (requestId) return viewOf(r.byRequest.get(String(requestId)));
  if (mode) return viewOf(r.active.get(mode));
  return null;
}

function progressText(op) {
  const when = new Date(op.startedAt).toTimeString().slice(0, 8);
  return `operation ${op.id.slice(0, 8)}, started ${when} from ${op.source === 'telegram' ? 'Telegram' : 'the dashboard'}, ${op.done} of ${op.total} done`;
}

/** The answer for a request that arrives while an operation is running. */
export function busyText(view) {
  return `"Sell all" is already running for ${view.mode} (${progressText(view)}). Nothing new was started; its result will show when it finishes.`;
}

/**
 * Runs one "Sell all" operation.
 * scope 'open-now': sells every position open when this is called.
 * scope 'bound': sells the given coins ({ mint, symbol, openedAt, buyTx }) that still match then.
 * beforeStart (optional): called once the lock is held, before anything is sold; returning false
 * means "don't start" (nothing is sold, the lock is released).
 * onConfirmed (optional): called once what will be processed is fixed, before the first sale.
 * summarize (optional): (report, op) => the result text kept with the operation (for status requests).
 * Returns { busy, active } | { refused } | { op, report }.
 */
export async function runSellAll({ t, mode, scope, coins = [], reason, source, requestId = null, beforeStart = null, onConfirmed = null, summarize = null }) {
  if (liveLocked(mode)) return { refused: 'live', message: SALE_REFUSAL }; // the safety lock: nothing is sold
  // 4e: during an emergency stop a manual sale is one position with its own confirmation.
  if (t.emergencyStop?.()) return { refused: 'emergency-stop', message: "The emergency stop is on: sell positions one at a time (each with its own confirmation). Nothing was sold." };
  const r = registry(t);
  const running = r.active.get(mode);
  if (running) return { busy: true, active: viewOf(running) };

  const op = { id: crypto.randomUUID(), requestId: requestId ? String(requestId) : null, mode, source, scope, state: 'running', startedAt: Date.now(), total: 0, done: 0 };
  r.active.set(mode, op);
  if (op.requestId) r.byRequest.set(op.requestId, op);
  const report = { sold: [], failed: [], unknown: [], alreadyClosed: [], reopened: [], notProcessed: [], openedDuringSale: [], notIncluded: [] };
  let atConfirmation = new Set();
  try {
    if (beforeStart && (await beforeStart()) === false) {
      op.state = 'not-started';
      return { op: viewOf(op), report: null };
    }
    // Confirmation: what is open now, and what this operation will process.
    const openNow = t.positionsList(mode);
    atConfirmation = new Set(openNow.map(identity));
    const entry = (c, p, extra = {}) => ({ mint: c.mint, symbol: c.symbol ?? p?.symbol ?? null, openedAt: c.openedAt ?? p?.openedAt ?? null, ...extra });
    const targets = scope === 'open-now' ? openNow.map((p) => ({ mint: p.mint, symbol: p.symbol, openedAt: p.openedAt, buyTx: p.buyTx ?? null })) : coins;
    const included = [];
    for (const c of targets) {
      const p = t.book(mode)[c.mint];
      if (!p) report.alreadyClosed.push(entry(c, null, { when: 'before confirmation' }));
      else if (!same(c, p)) report.reopened.push(entry(c, p, { when: 'before confirmation' }));
      else included.push({ c, decimals: p.decimals, amountAtConfirmation: p.amount });
    }
    if (scope === 'bound') {
      const kept = new Set(included.map((x) => identity({ ...x.c, buyTx: t.book(mode)[x.c.mint].buyTx })));
      for (const p of openNow) if (!kept.has(identity(p))) report.notIncluded.push(entry(p, p));
    }
    op.total = included.length;
    op.confirmedAt = Date.now();
    if (onConfirmed) await onConfirmed({ included: included.map((x) => x.c), report });

    let stopped = false;
    for (let i = 0; i < included.length; i++) {
      const { c, decimals, amountAtConfirmation } = included[i];
      const base = { mint: c.mint, symbol: c.symbol ?? null, openedAt: c.openedAt, decimals, amountAtConfirmation };
      // 4e: an emergency stop that starts during a "Sell all" ends it here: the rest is not sold.
      if (!stopped && t.emergencyStop?.()) stopped = true;
      if (stopped) {
        report.notProcessed.push(base);
        continue;
      }
      const pos = t.book(mode)[c.mint];
      if (!pos) report.alreadyClosed.push({ ...base, when: 'before its turn' });
      else if (!same(c, pos)) report.reopened.push({ ...base, when: 'before its turn' });
      else {
        const expect = { openedAt: c.openedAt, ...(c.buyTx !== undefined ? { buyTx: c.buyTx ?? null } : {}) };
        const failsBefore = pos.sellFails ?? 0;
        let res;
        let error = null;
        try {
          res = await t.sellPosition(mode, c.mint, 1, reason, { retries: 2, expect });
        } catch (e) {
          error = e;
        }
        const outcome = classify({ t, mode, mint: c.mint, pos, res, error, expect, failsBefore });
        const amounts = expect.amount != null ? { amountProcessed: expect.amount, amountReducedSinceConfirmation: (BigInt(amountAtConfirmation) - BigInt(expect.amount)).toString() } : {};
        const item = { ...base, ...amounts, ...(outcome.reason ? { reason: outcome.reason } : {}) };
        if (outcome.kind === 'sold') item.earlierSales = EARLIER_SALES;
        if (outcome.kind === 'alreadyClosed' || outcome.kind === 'reopened') item.when = 'during its turn';
        report[outcome.kind].push(item);
        if (outcome.kind === 'unknown') stopped = true; // never continue or retry after an unknown outcome
      }
      op.done = i + 1;
    }
    for (const p of t.positionsList(mode)) if (!atConfirmation.has(identity(p))) report.openedDuringSale.push(entry(p, p));
    op.state = stopped ? 'stopped' : 'finished';
    op.report = report;
    op.message = summarize ? summarize(report, viewOf(op)) : describe(report, { first: `Sold ${report.sold.length} of ${op.total} ${op.total === 1 ? 'position' : 'positions'}.` });
    return { op: viewOf(op), report };
  } catch (e) {
    // Something unexpected outside a single sale: stop, and say what wasn't reached.
    op.state = 'stopped';
    report.unknown.push({ mint: null, symbol: null, reason: e.message });
    op.report = report;
    op.message = describe(report, { first: `Sold ${report.sold.length} of ${op.total} ${op.total === 1 ? 'position' : 'positions'}.` });
    return { op: viewOf(op), report };
  } finally {
    op.endedAt = Date.now();
    r.active.delete(mode);
    const prev = r.last.get(mode);
    if (prev && prev !== op && prev.requestId && r.byRequest.get(prev.requestId) === prev) r.byRequest.delete(prev.requestId);
    r.last.set(mode, op);
  }
}

/**
 * What one sale attempt proves. "sold" needs a recorded sale; "failed" needs a confirmed practice
 * failure (a paper sale's only outside step is the price quote, before anything is recorded); every
 * other case, and every live failure, is "unknown".
 */
export function classify({ t, mode, mint, pos, res, error, expect, failsBefore }) {
  if (error) return { kind: 'unknown', reason: `the sale was interrupted by an error (${error.message})` };
  if (res?.expectFailed === 'closed') return { kind: 'alreadyClosed' };
  if (res?.expectFailed === 'reopened') return { kind: 'reopened' };
  if (res) return { kind: 'sold' };
  const still = t.book(mode)[mint] === pos;
  const unchanged = still && expect.amount != null && pos.amount === expect.amount;
  if (mode !== 'practice') return { kind: 'unknown', reason: 'no confirmed result' };
  if (unchanged && BigInt(expect.amount) <= 0n) return { kind: 'failed', reason: 'nothing left to sell' };
  if (unchanged && (pos.sellFails ?? 0) > failsBefore) return { kind: 'failed', reason: 'the sale failed; nothing was sold' };
  return { kind: 'unknown', reason: 'no confirmed result' };
}

/**
 * Plain-text summary. `first` is the opening sentence chosen by the caller; the rest is added only
 * when there is something to say.
 */
export function describe(report, { first = '', closedReopened = true } = {}) {
  const out = first ? [first] : [];
  const names = (xs) => xs.map(label).join(', ');
  const during = (xs) => xs.filter((x) => x.when !== 'before confirmation');
  const closed = during(report.alreadyClosed);
  const reopened = during(report.reopened);
  if (closedReopened) {
    if (closed.length) out.push(`${names(closed)} ${closed.length === 1 ? 'was' : 'were'} already closed before ${closed.length === 1 ? 'its' : 'their'} turn, so I didn't sell ${closed.length === 1 ? 'it' : 'them'} again.`);
    if (reopened.length) out.push(`${names(reopened)}: the position you confirmed is closed and the coin was bought again since. I didn't sell the new position${reopened.length === 1 ? '' : 's'}.`);
  }
  for (const s of report.sold) {
    if (BigInt(s.amountReducedSinceConfirmation ?? '0') > 0n) {
      out.push(`${label(s)}: sold the remaining ${fmtAmount(s.amountProcessed, s.decimals)}. It had been reduced by ${fmtAmount(s.amountReducedSinceConfirmation, s.decimals)} after you confirmed. Earlier sales of this position: ${EARLIER_SALES}.`);
    }
  }
  if (report.failed.length) out.push(`Not sold (the sale failed, nothing happened): ${report.failed.map((f) => `${label(f)}${f.reason === 'nothing left to sell' ? ' (nothing left to sell)' : ''}`).join(', ')}. ${report.failed.length === 1 ? 'It is' : 'They are'} still open.`);
  if (report.unknown.length) {
    const u = report.unknown.filter((x) => x.mint);
    out.push(`${u.length ? `The outcome for ${names(u)} is unknown` : 'Something unexpected happened, so the outcome is unknown'}. I stopped and sold nothing more. Check Positions and Telegram; nothing will be retried automatically.`);
  }
  if (report.notProcessed.length) out.push(`Not processed (stopped before ${report.notProcessed.length === 1 ? 'its' : 'their'} turn): ${names(report.notProcessed)}.`);
  if (report.openedDuringSale.length) {
    const n = report.openedDuringSale.length;
    out.push(`${n} position${n === 1 ? '' : 's'} opened while selling (${names(report.openedDuringSale)}); ${n === 1 ? 'it was' : 'they were'} not part of this sale and ${n === 1 ? 'is' : 'are'} still open.`);
  }
  return out.join(' ');
}
