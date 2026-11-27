// R1.2: the startup rules: always practice, the notice's facts, merging undelivered notices, the quiet
// window for identical quick restarts, and "delivered" only when Telegram confirmed it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forcePracticeMode, startupFacts, queueStartupNotice, addStartupWarning, takeQuietSummary, takeDroppedWarning, startupNoticeStatus, isImportant, STARTUP_QUIET_MS } from '../src/startup.js';
import { Telegram, CommandLog } from '../src/telegram.js';
import { tmpStore, quietLog, randomAddress } from './helpers.js';

const pos = (mint, extra = {}) => ({ mint, symbol: 'X', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.12, realizedSol: 0, source: 'w', openedAt: 1, boughtSol: 0.1, buyTx: 'sig', ...extra });
const SETTINGS = { stopLossPct: 40, takeProfitPct: 0, trailingStopPct: 50, ladderPct: 200 };

test('every saved mode becomes practice; positions are not touched', () => {
  for (const [saved, prev, odd] of [
    ['practice', 'practice', null],
    ['live', 'live', null],
    ['LIVE', null, 'LIVE'],
    [null, null, 'null'],
    [undefined, null, '(missing)'],
    [42, null, '42'],
  ]) {
    const live = { L1: pos('L1'), L2: pos('L2', { ladderDone: true }) };
    const practice = { P1: pos('P1') };
    const data = { mode: saved, positions: { live: structuredClone(live), practice: structuredClone(practice) } };
    const r = forcePracticeMode(data);
    assert.equal(data.mode, 'practice', `saved ${saved}`);
    assert.equal(r.previousMode, prev);
    assert.equal(r.unrecognizedMode, odd);
    assert.deepEqual(data.positions, { live, practice }, 'positions byte-for-byte the same');
  }
});

test('facts: counts per mode, which live exits are on, what makes a notice important', () => {
  const data = { positions: { live: { a: pos('a'), b: pos('b') }, practice: { c: pos('c') } }, wallets: { w1: {}, w2: {} }, paused: true };
  const f = startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: SETTINGS });
  assert.deepEqual(f.positions, { practice: 1, live: 2 });
  assert.deepEqual(f.liveExits, ['stop-loss 40%', 'trailing stop 50%', 'sell half at +200%']);
  assert.equal(f.wasLive, true);
  assert.equal(f.paused, true);
  assert.equal(f.wallets, 2);
  assert.equal(isImportant(f), true);
  const calm = startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} });
  assert.equal(isImportant(calm), false);
  assert.deepEqual(calm.liveExits, []);
});

// R1.3 requirement change (approved): the notice never claims live positions are managed. They are
// watched (with alerts), and the safety lock refuses live mode and every live sale until R4.
test('the notice text: practice, was live, counts, live positions watched, not sold (and when all exits are off)', () => {
  const data = { positions: { live: { a: pos('a') }, practice: { c: pos('c'), d: pos('d') } }, wallets: {} };
  const tg = {};
  queueStartupNotice(tg, startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: SETTINGS }), { now: 1000, protections: '🛡 Protections: …' });
  const text = tg.outbox[0].text;
  assert.match(text, /Bot started<\/b> · 🧪 PRACTICE/);
  assert.match(text, /Before this restart you were in 💰 live mode/);
  assert.match(text, /Every restart returns to practice\. <b>Live mode stays off while the safety lock is active\.<\/b>/);
  assert.match(text, /Positions: 2 practice · 1 live/);
  assert.match(text, /Your 1 live position is watched \(copied sells, missed-sell checks, stop-loss 40%[^)]*\): you get an alert when one would sell\. The bot will not sell live positions while the safety lock is active\./);
  assert.doesNotMatch(text, /still managed|managed with real money|\/live CONFIRM/);
  assert.match(text, /🛡 Protections/);
  assert.doesNotMatch(text, /I restarted while/, 'never looks like a Stage D notice');
  const off = {};
  queueStartupNotice(off, startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} }), { now: 1000 });
  assert.match(off.outbox[0].text, /copied sells, missed-sell checks\): you get an alert when one would sell\. The bot will not sell live positions while the safety lock is active\. \(Stop-loss and take-profit are off in your settings\.\)/);
  const none = {};
  queueStartupNotice(none, startupFacts({ data: { positions: { live: {}, practice: {} }, wallets: {} }, previousMode: 'practice', unrecognizedMode: null, settings: {} }), { now: 1 });
  assert.doesNotMatch(none.outbox[0].text, /live mode|still managed/);
});

test('starts before the notice was delivered become one notice; "was live" is never lost', () => {
  const tg = {};
  const data = { positions: { live: { a: pos('a') }, practice: {} }, wallets: {} };
  const first = startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: {} });
  queueStartupNotice(tg, first, { now: 1_000 });
  // 2nd and 3rd start: the disk already says practice (the switch was saved), Telegram still down.
  for (const now of [2_000, 3_000]) queueStartupNotice(tg, startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} }), { now });
  assert.equal(tg.outbox.length, 1, 'one notice, not three');
  const n = tg.outbox[0];
  assert.equal(n.starts.count, 3);
  assert.equal(n.starts.firstAt, 1_000);
  assert.equal(n.facts.wasLive, true, 'the first start was from live');
  assert.match(n.text, /Started 3 times since/);
  assert.match(n.text, /Before this restart you were in 💰 live mode/);
});

test('a notice that may already have been sent is replaced, and says so', () => {
  const tg = {};
  const data = { positions: { live: {}, practice: {} }, wallets: {} };
  const f = () => startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} });
  queueStartupNotice(tg, f(), { now: 1 });
  tg.outbox[0].uncertain = true; // Telegram may have taken it, then the bot stopped
  queueStartupNotice(tg, f(), { now: 2 });
  assert.equal(tg.outbox.length, 1);
  assert.equal(tg.outbox[0].uncertain, false, 'no generic "may have sent" line on top');
  assert.match(tg.outbox[0].text, /This replaces a start message that may already have reached you/);
});

test('quiet window: identical quick restarts after a delivered notice are summed up; anything important is reported at once', () => {
  const data = { positions: { live: { a: pos('a') }, practice: {} }, wallets: {} };
  const calm = () => startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} });
  const tg = {};
  queueStartupNotice(tg, calm(), { now: 0 });
  // delivered (flushOutbox records this when Telegram confirms)
  tg.startup.delivered = { at: 0, key: tg.outbox[0].key };
  tg.outbox = [];
  assert.equal(queueStartupNotice(tg, calm(), { now: 60_000 }).quiet, true);
  assert.equal(queueStartupNotice(tg, calm(), { now: 120_000 }).quiet, true);
  assert.equal(tg.outbox.length, 0);
  assert.equal(tg.startup.quiet.count, 2);

  // Never held back: a restart from live, a changed count, a warning, a new wallet, an unreadable mode.
  const important = [
    startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: {} }),
    startupFacts({ data: { ...data, positions: { live: {}, practice: {} } }, previousMode: 'practice', unrecognizedMode: null, settings: {} }),
    startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {}, warnings: ['disk'] }),
    startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {}, createdWallet: randomAddress() }),
    startupFacts({ data, previousMode: null, unrecognizedMode: 'LIVE', settings: {} }),
  ];
  for (const f of important) {
    const t2 = structuredClone(tg);
    const r = queueStartupNotice(t2, f, { now: 180_000 });
    assert.equal(r.quiet, false);
    assert.equal(t2.outbox.length, 1);
    assert.match(t2.outbox[0].text, /Started 3 times since/, 'the held-back restarts are counted in');
    assert.equal(t2.startup.quiet, undefined);
  }

  // The summary when the window ends.
  const s = takeQuietSummary(tg);
  assert.match(s, /I restarted 2 more times since .*Nothing else changed/);
  assert.equal(takeQuietSummary(tg), null, 'only once');
  // After the window, a full notice again.
  assert.equal(queueStartupNotice(tg, calm(), { now: STARTUP_QUIET_MS + 1 }).quiet, false);
});

test('a save failure at startup is always reported, even inside the quiet window', () => {
  const data = { positions: { live: {}, practice: {} }, wallets: {} };
  const calm = () => startupFacts({ data, previousMode: 'practice', unrecognizedMode: null, settings: {} });
  const tg = {};
  queueStartupNotice(tg, calm(), { now: 0 });
  tg.startup.delivered = { at: 0, key: tg.outbox[0].key };
  tg.outbox = [];
  const f = calm();
  assert.equal(queueStartupNotice(tg, f, { now: 1000 }).quiet, true);
  addStartupWarning(tg, f, "I couldn't save to disk at startup", { now: 1000 });
  assert.equal(tg.outbox.length, 1);
  assert.match(tg.outbox[0].text, /couldn't save to disk at startup/);
  // and with a notice already waiting, the warning is added to it
  const t2 = {};
  const g = calm();
  queueStartupNotice(t2, g, { now: 1 });
  addStartupWarning(t2, g, 'disk problem', { now: 1 });
  assert.equal(t2.outbox.length, 1);
  assert.match(t2.outbox[0].text, /⚠️ disk problem/);
});

function telegramWith(store, api) {
  const tg = new Telegram({ token: '1:x', ownerId: '4242', apiBase: 'http://127.0.0.1:9', log: quietLog });
  tg.cmdLog = new CommandLog(store);
  tg.api = api;
  return tg;
}

test('"delivered" is recorded only when Telegram confirms; a failed send leaves it waiting; a dropped one is reported next start', async () => {
  const store = tmpStore();
  const L = new CommandLog(store);
  const data = { positions: { live: {}, practice: {} }, wallets: {} };
  queueStartupNotice(L.data, startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: {} }), { now: Date.now() });
  store.saveNow();

  const down = telegramWith(store, async () => {
    throw Object.assign(new Error('Bad Gateway'), { status: 502 });
  });
  await down.flushOutbox();
  assert.equal(store.data.telegram.startup.deliveredAt, null);
  assert.equal(store.data.telegram.outbox.length, 1, 'still waiting');
  assert.equal(startupNoticeStatus(store.data.telegram).pending, true);

  const sent = [];
  const up = telegramWith(store, async (method, body) => (sent.push(body.text), { message_id: 1 }));
  await up.flushOutbox();
  assert.equal(sent.length, 1);
  assert.ok(store.data.telegram.startup.deliveredAt > 0);
  assert.equal(store.data.telegram.startup.delivered.key, JSON.parse(JSON.stringify(store.data.telegram.startup.delivered.key)));
  assert.deepEqual(startupNoticeStatus(store.data.telegram), { queuedAt: store.data.telegram.startup.queuedAt, deliveredAt: store.data.telegram.startup.deliveredAt, pending: false, droppedAt: null, quietRestarts: 0 });

  // Dropped after 24 hours: recorded, and the next start says so (once).
  queueStartupNotice(store.data.telegram, startupFacts({ data, previousMode: 'live', unrecognizedMode: null, settings: {} }), { now: Date.now() - 25 * 3600_000 });
  store.data.telegram.outbox[0].at = Date.now() - 25 * 3600_000;
  await down.flushOutbox();
  assert.equal(store.data.telegram.outbox.length, 0);
  assert.equal(store.data.telegram.startup.deliveredAt, null);
  assert.ok(store.data.telegram.startup.dropped);
  assert.match(takeDroppedWarning(store.data.telegram), /never reached you/);
  assert.equal(takeDroppedWarning(store.data.telegram), null);
});
