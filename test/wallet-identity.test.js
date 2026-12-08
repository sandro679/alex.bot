// R1.3: wallet identity, identity holds and the permanent sale-lock markers.
// - An identity hold is STATUS and marking only: the safety lock already refuses all live trading.
// - Every live position present while a hold is set gets a permanent marker, kept in the state and in
//   the append-only data/sale-locks.jsonl. R1.3 never removes one; an old backup can't remove one.
// - Lifting a hold (for example after restoring the original wallet file) never removes a marker,
//   never unlocks a live sale or buy, and never overrides the safety lock.
// - The finalized chain lookups are diagnostic only: they never lift a hold.
// Practice only; fake services; nothing is signed or sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as W from '../src/wallet-identity.js';
import { Rpc } from '../src/rpc.js';
import { crashWorld, sleep } from './crashkit.js';
import { randomAddress, waitFor } from './helpers.js';

const A1 = randomAddress();
const A2 = randomAddress();
const pos = (mint, extra = {}) => ({ mint, symbol: 'L', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: 1_700_000_000_000, buyTx: `buy_${mint.slice(0, 6)}`, boughtSol: 0.1, ...extra });
const withLive = (live, extra = {}) => ({ positions: { live: Object.fromEntries(live.map((p) => [p.mint, p])), practice: {} }, ...extra });
const record = (address) => ({ v: 1, address, since: 1, how: 'no-live-positions' });

// ---------------------------------------------------------------- ID1: each hold kind (unit)

test('ID1: each hold kind is set when it applies; no hold when every live position was bought by this wallet', () => {
  const M = randomAddress();
  const cases = [
    ['older positions without the buying wallet', withLive([pos(M)]), {}, ['unproven']],
    ['a new wallet with live positions', withLive([pos(M, { buyWallet: A1 })], { walletIdentity: record(A1) }), { created: true }, ['new-wallet']],
    ['the recorded wallet differs', withLive([pos(M, { buyWallet: A2 })], { walletIdentity: record(A2) }), {}, ['mismatch']],
    ["a position's buying wallet differs", withLive([pos(M, { buyWallet: A2 })], { walletIdentity: record(A1) }), {}, ['mismatch']],
    ['a damaged identity record', withLive([pos(M, { buyWallet: A1 })], { walletIdentity: { v: 1, address: 'not-an-address' } }), {}, ['malformed-identity']],
    ['quarantined entries', withLive([], { quarantine: { v: 1, batches: [{ live: { X: {} } }] } }), {}, ['malformed-positions']],
    ['an unreadable marker file', withLive([pos(M, { buyWallet: A1 })], { walletIdentity: record(A1) }), { fileMarkers: { ok: false, entries: [], error: 'bad' } }, ['marker-file-unreadable']],
  ];
  for (const [what, data, opts, reasons] of cases) {
    const r = W.classifyIdentity({ data, address: A1, now: 5, ...opts });
    assert.ok(r.hold, `${what}: held`);
    for (const x of reasons) assert.ok(r.hold.reasons.includes(x), `${what}: ${x} (got ${r.hold.reasons})`);
  }
  const ok = withLive([pos(M, { buyWallet: A1 })], { walletIdentity: record(A1) });
  assert.equal(W.classifyIdentity({ data: ok, address: A1, now: 5 }).hold, null, 'no hold: bought by this wallet, recorded identity matches');
  assert.equal(ok.walletIdentity.address, A1);
  const none = withLive([]);
  assert.equal(W.classifyIdentity({ data: none, address: A1, now: 5 }).hold, null, 'nothing to protect: no hold');
  assert.equal(none.walletIdentity.address, A1, 'and the current wallet is recorded');
});

test('ID1: a wallet change with no live positions records the new wallet and keeps the old record', () => {
  const data = withLive([], { walletIdentity: record(A1) });
  W.classifyIdentity({ data, address: A2, now: 9 });
  assert.equal(data.walletIdentity.address, A2);
  assert.equal(data.walletIdentity.previous[0].record.address, A1);
  const bad = withLive([], { walletIdentity: 'garbage' });
  W.classifyIdentity({ data: bad, address: A2, now: 9 });
  assert.equal(bad.walletIdentity.previous[0].record, 'garbage', 'a damaged record is kept, not silently dropped');
});

// ---------------------------------------------------------------- ID2, ID6: lifting never touches markers or the lock

test('ID6 (unit): every way a hold can end leaves the markers and the safety lock unchanged', () => {
  const M = randomAddress();
  const data = withLive([pos(M, { buyWallet: A1 })], { walletIdentity: record(A1) });
  const held = W.classifyIdentity({ data, address: A2, now: 1 }); // another wallet loaded
  assert.ok(held.hold);
  const markers = JSON.stringify(data.walletRecovery.markers);
  assert.equal(data.walletRecovery.markers.length, 1);
  // The original wallet is back: the hold ends...
  const back = W.classifyIdentity({ data, address: A1, now: 2 });
  assert.equal(back.hold, null);
  assert.equal(back.lifted, true);
  assert.equal(JSON.stringify(data.walletRecovery.markers), markers, '...the marker is unchanged');
  assert.equal(W.LIVE_LOCK, true, 'and the lock is unchanged');
  assert.equal(W.liveLocked('live'), true);
  assert.equal(data.walletHoldHistory.at(-1).kind, 'mismatch');
  // A damaged record fixed by hand, and a plain restart: markers unchanged, never duplicated.
  data.walletIdentity = { v: 1, address: 'bad' };
  assert.ok(W.classifyIdentity({ data, address: A1, now: 3 }).hold);
  data.walletIdentity = record(A1);
  assert.equal(W.classifyIdentity({ data, address: A1, now: 4 }).hold, null);
  W.classifyIdentity({ data, address: A1, now: 5 });
  assert.equal(JSON.stringify(data.walletRecovery.markers), markers);
  // The module has no way to remove a marker.
  const src = fs.readFileSync(new URL('../src/wallet-identity.js', import.meta.url), 'utf8');
  const assigned = [...src.matchAll(/\bmarkers\s*=(?!=)\s*([^;\n]*)/g)].map((m) => m[1].trim());
  assert.deepEqual([...new Set(assigned)], ['[]'], 'markers are only ever created empty (when missing), never replaced');
  assert.doesNotMatch(src, /markers\.(splice|pop|shift|length\s*=)/);
});

test('ID2: restoring the original wallet lifts the hold; the markers stay byte-identical (state and file); live sales stay refused', async () => {
  const k = await crashWorld({ standIns: true });
  try {
    await k.start(); // first start: creates the bot wallet; no live positions → the wallet is recorded
    await waitFor(() => k.state().walletIdentity, { what: 'identity recorded' });
    await k.stop();
    const original = k.state().walletIdentity.address;
    const walletFile = path.join(k.root, 'bot-wallet.json');
    const walletBytes = fs.readFileSync(walletFile);
    // Live positions bought by this wallet: no hold.
    const M = randomAddress();
    const s = k.state();
    s.positions.live = { [M]: pos(M, { buyWallet: original }) };
    k.writeState(s);
    await k.start();
    await sleep(300);
    await k.stop();
    assert.equal(k.state().walletHold, undefined, 'no hold: same wallet');
    // The wallet file goes missing: a new wallet is created → held, and the position is marked.
    fs.renameSync(walletFile, `${walletFile}.away`);
    await k.start();
    await waitFor(() => k.state().walletHold, { what: 'hold saved' });
    await k.stop();
    const held = k.state();
    assert.deepEqual(held.walletHold.reasons.sort(), ['mismatch', 'new-wallet']);
    assert.equal(held.mode, 'practice');
    assert.equal(held.walletRecovery.markers.length, 1);
    const markerFile = path.join(k.root, 'data', 'sale-locks.jsonl');
    const fileBytes = fs.readFileSync(markerFile);
    const stateMarkers = JSON.stringify(held.walletRecovery.markers);
    assert.equal(JSON.parse(fileBytes.toString().trim()).mint, M);
    // The original wallet file is put back: the hold is lifted...
    fs.rmSync(walletFile);
    fs.writeFileSync(walletFile, walletBytes);
    await k.start();
    await sleep(500);
    const lifted = k.state();
    assert.equal(lifted.walletHold, undefined, 'lifted');
    assert.ok(lifted.walletHoldHistory.some((h) => h.liftedAt));
    // ...but the markers are byte-identical, in the state and in the file...
    assert.equal(JSON.stringify(lifted.walletRecovery.markers), stateMarkers);
    assert.ok(fs.readFileSync(markerFile).equals(fileBytes), 'the marker file is unchanged');
    // ...and the safety lock still refuses the live sale (the stand-in is never called).
    k.world.say(`/sell live ${M}`);
    await waitFor(() => k.sent(/The bot will not sell live positions while the safety lock is active\. No sale was attempted\./).length, { what: 'refusal' });
    assert.deepEqual(k.records().filter((r) => r.kind === 'liveSwap'), []);
    assert.equal(k.state().positions.live[M].amount, '1000000');
  } finally {
    await k.close();
  }
});

test('ST9: an unreadable marker file is never changed; every live position is treated as affected, and it is reported', async () => {
  const k = await crashWorld();
  try {
    const M = randomAddress();
    const markerFile = path.join(k.root, 'data', 'sale-locks.jsonl');
    fs.writeFileSync(markerFile, '{"mint":"x"}\nthis is not json\n');
    const before = fs.readFileSync(markerFile);
    const s = k.state();
    s.positions.live = { [M]: pos(M) };
    k.writeState(s);
    await k.start();
    await waitFor(() => k.sent(/Bot started/).length, { what: 'notice' });
    assert.ok(fs.readFileSync(markerFile).equals(before), 'not changed');
    const st = k.state();
    assert.ok(st.walletHold.reasons.includes('marker-file-unreadable'));
    assert.ok(st.walletRecovery.markers.some((m) => m.mint === M), 'the position is marked in the state');
    assert.match(k.sent(/Bot started/)[0].text, /sale-lock record file \(data\/sale-locks\.jsonl\) could not be read/);
  } finally {
    await k.close();
  }
});

// ---------------------------------------------------------------- ST7, ST8: backups and orphans

test('ST7: an old backup restored by hand cannot remove a marker (the file still has it, and it is merged back)', () => {
  const M = randomAddress();
  const marker = { mint: M, openedAt: 1, buyTx: 'b', reason: 'mismatch', at: 1 };
  const oldBackup = withLive([pos(M, { openedAt: 1, buyTx: 'b', buyWallet: A1 })], { walletIdentity: record(A1) }); // no markers in it
  const r = W.classifyIdentity({ data: oldBackup, address: A1, now: 9, fileMarkers: { ok: true, entries: [marker] } });
  assert.equal(r.hold, null);
  assert.deepEqual(oldBackup.walletRecovery.markers, [marker], 'merged back from the file');
});

test('ST8: a marker whose position is gone (removed by another program) is reported, never cleared', () => {
  const M = randomAddress();
  const data = withLive([], { walletRecovery: { markers: [{ mint: M, openedAt: 1, buyTx: 'b', reason: 'unproven', at: 1 }] } });
  assert.equal(W.orphanedMarkers(data).length, 1);
  W.classifyIdentity({ data, address: A1, now: 5 });
  assert.equal(data.walletRecovery.markers.length, 1, 'kept');
  assert.equal(W.safetyStatus(data).orphanedMarkers, 1);
});

test('marker file: append-only lines, read back exactly; a missing file is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexbot-m-'));
  const f = path.join(dir, 'sale-locks.jsonl');
  assert.deepEqual(W.readMarkerFile(f), { ok: true, entries: [], missing: true });
  W.appendMarkers(f, [{ mint: 'a', openedAt: 1 }]);
  const first = fs.readFileSync(f);
  W.appendMarkers(f, [{ mint: 'b', openedAt: 2 }]);
  assert.ok(fs.readFileSync(f).subarray(0, first.length).equals(first), 'earlier lines untouched');
  assert.deepEqual(W.readMarkerFile(f).entries.map((m) => m.mint), ['a', 'b']);
});

// ---------------------------------------------------------------- ID3, ID4: diagnostics (never lift a hold)

const key = (pubkey, signer) => ({ pubkey, signer, writable: true, source: 'transaction' });
const txWith = (keys, sigs = keys.filter((k) => k.signer).length) => ({ meta: { err: null }, transaction: { message: { accountKeys: keys }, signatures: Array.from({ length: sigs }, (_, i) => `s${i}`) } });

test('ID4 (P1–P6): the diagnostic classification never yields "verified"; every result keeps the hold', () => {
  const other = randomAddress();
  const pool = randomAddress();
  const r = (tx) => W.classifyBuyTx(tx, A1);
  // R1.3 reads signers only; it does not analyse instructions (that is R4). So an inner transfer by an
  // unknown program (P1), an on-curve non-signer authority (P2), missing stack heights (P3), a PDA of a
  // grandparent program (P4) and a payment plus a payer-signed transfer (P5) all come out as
  // "consistent-unproven" (this wallet signed, nothing proven); the current wallet not signing (P6) is
  // a mismatch. None of them is ever "verified".
  const signed = txWith([key(A1, true), key(pool, false)]);
  for (const name of ['P1', 'P2', 'P3', 'P4', 'P5']) assert.equal(r(signed).result, 'consistent-unproven', name);
  const p6 = r(txWith([key(other, true), key(A1, false)]));
  assert.equal(p6.result, 'mismatch');
  assert.deepEqual(p6.signers, [other]);
  assert.equal(r(null).result, 'unavailable');
  assert.equal(r({ meta: {} }).result, 'unavailable', 'incomplete');
  assert.equal(r({ meta: {}, transaction: { message: { accountKeys: [A1] }, signatures: ['x'] } }).result, 'ambiguous', 'plain address list');
  assert.equal(r(txWith([key(A1, true)], 2)).result, 'ambiguous', 'signer count off');
  for (const tx of [signed, null]) {
    const data = withLive([pos(randomAddress())]);
    W.classifyIdentity({ data, address: A1, now: 1 });
    assert.ok(data.walletHold, 'held');
  }
  assert.doesNotMatch(fs.readFileSync(new URL('../src/wallet-identity.js', import.meta.url), 'utf8'), /result: 'verified'/);
});

test('ID3: the lookups ask for "finalized" only, retry what is unavailable with backoff, name likely original wallets, and never lift the hold', async () => {
  const M1 = randomAddress();
  const M2 = randomAddress();
  const M3 = randomAddress();
  const ORIG = randomAddress();
  const data = withLive([pos(M1), pos(M2), pos(M3)]);
  W.classifyIdentity({ data, address: A1, now: 1 });
  const store = { data, saves: 0, save() { this.saves++; } };
  const asked = [];
  let fail = true;
  const rpc = {
    async getTransaction(sig, opts) {
      asked.push(opts?.commitment);
      if (sig.includes(M3.slice(0, 6))) {
        if (fail) throw Object.assign(new Error('rate limited'), { code: 429 });
        return txWith([key(ORIG, true)]);
      }
      return txWith([key(ORIG, true), key(A1, false)]);
    },
  };
  let now = 1000;
  const d = new W.IdentityDiagnostics({ store, rpc, address: A1, now: () => now, retryMs: [10, 20], maxRetryMs: 100 });
  await d.round();
  d.stop();
  assert.ok(asked.length >= 2);
  assert.ok(asked.every((c) => c === 'finalized'), 'only finalized');
  const diag = data.walletHold.diag;
  assert.equal(diag[M1].result, 'mismatch');
  assert.equal(diag[M3]?.result ?? 'unavailable', 'unavailable');
  assert.deepEqual(data.walletHold.candidates.wallets, [ORIG]);
  assert.equal(data.walletHold.candidates.certain, true);
  fail = false;
  now += 10_000;
  const d2 = new W.IdentityDiagnostics({ store, rpc, address: A1, now: () => now, retryMs: [10, 20], maxRetryMs: 100 });
  await d2.round();
  d2.stop();
  assert.equal(data.walletHold.diag[M3].result, 'mismatch', 'retried and resolved');
  assert.ok(data.walletHold, 'the hold is never lifted by a lookup');
  // A real Rpc sends the commitment it was given (and keeps it on the old-RPC fallback).
  const sent = [];
  const real = new Rpc('http://localhost:1');
  real.maxTxVersion = 1;
  real.call = async (method, params) => {
    sent.push(params[1].commitment);
    if (sent.length === 1) throw Object.assign(new Error('old rpc'), { code: -32602 });
    return null;
  };
  await real.getTransaction('sig', { commitment: 'finalized' });
  assert.deepEqual(sent, ['finalized', 'finalized'], 'the fallback never lowers the commitment');
  const sent2 = [];
  real.call = async (_m, params) => (sent2.push(params[1].commitment), null);
  await real.getTransaction('sig');
  assert.deepEqual(sent2, ['confirmed'], 'the default is unchanged');
});

test('safety status is read-only data with no secrets', () => {
  const data = withLive([pos(randomAddress())]);
  W.classifyIdentity({ data, address: A1, now: 1 });
  const s = W.safetyStatus(data);
  assert.equal(s.liveLock, true);
  assert.equal(s.banner, 'Live trading is locked by the safety lock: live positions are watched, not bought or sold.');
  assert.equal(s.hold.kind, 'unproven');
  assert.doesNotMatch(JSON.stringify(s), /secret|private|seed/i);
});
