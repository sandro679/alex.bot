// R1.3 (30 Nov): "Sell all" as one operation (sell-all.js) and the after-wait position check on sales
// you confirm. A running app (practice, fake world) with prepared practice positions. Slow or failing
// price requests come from the fake world's Jupiter (intercept), never from stubbing the code under
// test; the one exception is O3, which makes the trade-history write throw to model an error after a
// sale was recorded. No test switches to live mode, signs or executes anything (tripwire on).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { runSellAll, activeSellAll, classify, describe, EARLIER_SALES } from '../src/sell-all.js';
import { decide, saveEntry, loadEntry, clearEntry, newRequestId, KEY_PREFIX, TEXT } from '../src/ui/sell-status.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REOPENED_TG = /the position this was for is closed, and the coin was bought again since\. I didn't sell the new position/;

function request(url, body) {
  let req;
  const done = new Promise((resolve, reject) => {
    const u = new URL(url);
    req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
  return { req, done };
}

const posOf = (m, sym, i, extra = {}) => ({ mint: m, symbol: sym, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1, buyTx: null, ...extra });

function prepareRoot(symbols, extra = {}) {
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const mints = symbols.map(() => randomAddress());
  const practice = Object.fromEntries(mints.map((m, i) => [m, posOf(m, symbols[i], i, extra[symbols[i]] ?? {})]));
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ mode: 'practice', positions: { practice, live: {} } }));
  return { root, mints };
}

/** Slow or failing price requests (sales included) for chosen coins, in the fake world. */
function jupiterRules(world) {
  const slow = new Map();
  const hold = new Map(); // mint → a promise: the sale waits until the test releases it
  const drop = new Set();
  world.intercept = async (kind, method, p) => {
    if (kind !== 'jupiter' || method !== 'order') return undefined;
    if (hold.has(p.inputMint)) await hold.get(p.inputMint);
    if (slow.has(p.inputMint)) await sleep(slow.get(p.inputMint));
    if (drop.has(p.inputMint)) return 'drop';
    return undefined;
  };
  return { slow, hold, drop };
}

async function setup({ symbols = ['AAA', 'BBB', 'CCC'], log = quietLog, extra = {} } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const rules = jupiterRules(world);
  const { root, mints } = prepareRoot(symbols, extra);
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log, onQuit: () => {} });
  await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
  const bot = app.ctx.bot;
  const t = bot.trader;
  t.sellRetryMs = 20;
  const calls = [];
  const realSell = t.sellPosition.bind(t);
  t.sellPosition = (...a) => (calls.push(a), realSell(...a));
  const M = Object.fromEntries(symbols.map((s, i) => [s, mints[i]]));
  const s = {
    world,
    app,
    bot,
    t,
    M,
    rules,
    calls,
    realSell,
    api: (p, b) => request(`${app.url}${p.slice(1)}`, b).done,
    send: (p, b) => request(`${app.url}${p.slice(1)}`, b),
    open: () => t.positionsList('practice').map((p) => p.symbol).sort(),
    soldSymbols: () => (t.state.history ?? []).filter((h) => h.side === 'sell' && h.mode === 'practice').map((h) => h.symbol),
    /** A position of `sym`'s coin closed elsewhere and bought again (a newer position). */
    async reopen(sym) {
      const old = t.book('practice')[M[sym]];
      if (old) await realSell('practice', M[sym], 1, 'copied sell');
      t.book('practice')[M[sym]] = { ...posOf(M[sym], sym, 0), openedAt: Date.now() + 1000 };
      return t.book('practice')[M[sym]];
    },
    addPos(sym) {
      const m = randomAddress();
      M[sym] = m;
      t.book('practice')[m] = { ...posOf(m, sym, 0), openedAt: Date.now() };
      return m;
    },
    /** While another sale of `sym` is running, make that wait end with the coin bought again. */
    reopenAfterInFlight(sym) {
      const key = `practice:${M[sym]}`;
      const running = t.inFlight.get(key);
      assert.ok(running, `a sale of ${sym} is running`);
      t.inFlight.set(key, running.then(async (r) => {
        t.book('practice')[M[sym]] = { ...posOf(M[sym], sym, 0), openedAt: Date.now() + 2000 };
        return r;
      }));
    },
    async ask(text, re) {
      const n = world.sent.length;
      world.say(text);
      return waitFor(() => world.sent.slice(n).find((m) => re.test(m.text)), { what: `reply to ${text}` });
    },
    async tapFor(data, re) {
      const n = world.sent.length;
      world.tap(data, 1);
      return waitFor(() => world.sent.slice(n).find((m) => re.test(m.text)), { what: `reply to ${data}` });
    },
    yesOf: (msg) => world.buttons(msg).find((b) => b.callback_data.startsWith('sc!')).callback_data,
    /** Tap a button that adds the "Yes" button to its own message; returns that button. */
    async tapForEditedYes(data) {
      const n = world.edits.length;
      world.tap(data, 1);
      const e = await waitFor(() => world.edits.slice(n).find((x) => world.buttons(x).some((b) => b.callback_data.startsWith('sc!'))), { what: `Yes button after ${data}` });
      return world.buttons(e).find((b) => b.callback_data.startsWith('sc!')).callback_data;
    },
    sentAfter: (n, re) => world.sent.slice(n).filter((m) => re.test(m.text)),
    async close() {
      await app.stop();
      world.close();
    },
  };
  return s;
}

const dashboardCalls = (s) => s.calls.filter((a) => a[3] === 'you sold it from the dashboard').length;

// ------------------------------------------------------------------ binding and the report (dashboard)

test('B1/B3/R2/O1: dashboard Sell all fixes its positions at confirmation; one bought again before its turn and one closed before its turn are not sold; one opened during the sale is reported, not sold', async () => {
  const s = await setup();
  const hits = T.hits.length;
  try {
    s.rules.slow.set(s.M.AAA, 600);
    const pending = s.api('/api/sell', { mode: 'practice', mint: 'all' });
    await waitFor(() => activeSellAll(s.t, 'practice') && s.calls.length >= 1, { what: 'operation running' });
    const newBBB = await s.reopen('BBB');
    await s.realSell('practice', s.M.CCC, 1, 'copied sell');
    s.addPos('NEW');
    const r = await pending;
    assert.equal(r.status, 200);
    const rep = r.json.report;
    assert.deepEqual(rep.sold.map((x) => x.symbol), ['AAA']);
    assert.deepEqual(rep.reopened.map((x) => [x.symbol, x.when]), [['BBB', 'before its turn']]);
    assert.deepEqual(rep.alreadyClosed.map((x) => [x.symbol, x.when]), [['CCC', 'before its turn']]);
    assert.deepEqual(rep.openedDuringSale.map((x) => x.symbol).sort(), ['BBB', 'NEW'], 'the new BBB position and NEW were both opened after confirmation');
    assert.deepEqual([rep.failed, rep.unknown, rep.notProcessed, rep.notIncluded].map((x) => x.length), [0, 0, 0, 0]);
    assert.equal(r.json.tried, 3);
    assert.equal(r.json.state, 'finished');
    assert.match(r.json.message, /^Sold 1 of the 3 positions open\. /);
    assert.match(r.json.message, /\$CCC was already closed before its turn, so I didn't sell it again\./);
    assert.match(r.json.message, /\$BBB: the position you confirmed is closed and the coin was bought again since\. I didn't sell the new position\./);
    assert.match(r.json.message, /2 positions opened while selling \((\$BBB, \$NEW|\$NEW, \$BBB)\); they were not part of this sale and are still open\./);
    assert.equal(s.t.book('practice')[s.M.BBB], newBBB, 'the new BBB position is not sold');
    assert.deepEqual(s.open(), ['BBB', 'NEW']);
    assert.equal(s.soldSymbols().filter((x) => x === 'AAA').length, 1, 'AAA: one recorded sale (O1)');
    assert.equal(activeSellAll(s.t, 'practice'), null, 'lock released');
    assert.equal(T.hits.length, hits);
  } finally {
    await s.close();
  }
});

test('B2: a position bought again while its turn waits for another sale of the same coin is not sold (checked after the wait)', async () => {
  const s = await setup({ symbols: ['AAA'] });
  try {
    s.rules.slow.set(s.M.AAA, 500);
    const other = s.realSell('practice', s.M.AAA, 1, 'copied sell');
    s.reopenAfterInFlight('AAA');
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    await other;
    assert.deepEqual(r.json.report.reopened.map((x) => [x.symbol, x.when]), [['AAA', 'during its turn']]);
    assert.equal(r.json.report.sold.length, 0);
    assert.deepEqual(s.open(), ['AAA'], 'the new AAA position is kept');
    assert.equal(s.soldSymbols().length, 1, 'only the other sale');
  } finally {
    await s.close();
  }
});

test('P1/P2/P3: partial sales are reported only with recorded token amounts (reduced before its turn, and while its turn waited); earlier sales: token amount not recorded', async () => {
  const s = await setup({ extra: { CCC: { costSol: 0.05, boughtSol: 0.1 } } });
  try {
    s.rules.slow.set(s.M.BBB, 900);
    s.rules.slow.set(s.M.AAA, 300);
    const half = s.realSell('practice', s.M.BBB, 0.5, 'take-profit ladder'); // running when its turn comes
    const pending = s.api('/api/sell', { mode: 'practice', mint: 'all' });
    await waitFor(() => s.calls.some((a) => a[1] === s.M.AAA && a[3] === 'you sold it from the dashboard'), { what: 'AAA turn' });
    await s.realSell('practice', s.M.CCC, 0.25, 'copied sell'); // done before its turn
    const r = await pending;
    await half;
    const byS = Object.fromEntries(r.json.report.sold.map((x) => [x.symbol, x]));
    assert.deepEqual(Object.keys(byS).sort(), ['AAA', 'BBB', 'CCC']);
    assert.deepEqual([byS.AAA.amountAtConfirmation, byS.AAA.amountProcessed, byS.AAA.amountReducedSinceConfirmation], ['1000000', '1000000', '0']);
    assert.deepEqual([byS.BBB.amountAtConfirmation, byS.BBB.amountProcessed, byS.BBB.amountReducedSinceConfirmation], ['1000000', '500000', '500000']);
    assert.deepEqual([byS.CCC.amountAtConfirmation, byS.CCC.amountProcessed, byS.CCC.amountReducedSinceConfirmation], ['1000000', '750000', '250000']);
    for (const x of Object.values(byS)) {
      assert.equal(BigInt(x.amountProcessed) + BigInt(x.amountReducedSinceConfirmation), BigInt(x.amountAtConfirmation), 'the amounts add up');
      assert.equal(x.earlierSales, EARLIER_SALES);
    }
    assert.match(r.json.message, /\$BBB: sold the remaining 0\.5\. It had been reduced by 0\.5 after you confirmed\. Earlier sales of this position: token amount not recorded\./);
    assert.match(r.json.message, /\$CCC: sold the remaining 0\.75\. It had been reduced by 0\.25 after you confirmed\./);
    assert.doesNotMatch(r.json.message, /\$AAA: sold the remaining/, 'nothing to say for an unreduced position');
    // P3: nothing is derived from cost (costSol / boughtSol) — no percentage, no cost fields.
    assert.doesNotMatch(r.json.message, /%/);
    assert.doesNotMatch(JSON.stringify(r.json.report), /costSol|boughtSol|%/);
  } finally {
    await s.close();
  }
});

// ------------------------------------------------------------------ outcomes

test('O2/L3: a confirmed practice failure is "failed", the other coins are still sold, nothing retries by itself, and trying again is a new operation', async () => {
  const s = await setup();
  try {
    s.rules.drop.add(s.M.AAA);
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(r.json.state, 'finished');
    assert.deepEqual(r.json.report.failed.map((x) => [x.symbol, x.reason]), [['AAA', 'the sale failed; nothing was sold']]);
    assert.deepEqual(r.json.report.sold.map((x) => x.symbol).sort(), ['BBB', 'CCC']);
    assert.match(r.json.message, /^Sold 2 of the 3 positions open\. Not sold \(the sale failed, nothing happened\): \$AAA\. It is still open\.$/);
    assert.equal(s.t.book('practice')[s.M.AAA].amount, '1000000', 'unchanged');
    const n = s.calls.length;
    await sleep(500);
    assert.equal(s.calls.length, n, 'no automatic retry');
    s.rules.drop.delete(s.M.AAA);
    const again = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.notEqual(again.json.id, r.json.id, 'a new operation');
    assert.deepEqual(again.json.report.sold.map((x) => x.symbol), ['AAA']);
    assert.match(again.json.message, /^Sold 1 of the 1 position open\.$/);
  } finally {
    await s.close();
  }
});

test('O3/L4: an error after a sale was recorded makes it "unknown": the operation stops, the rest are not processed, nothing is retried, and the record is kept', async () => {
  const s = await setup();
  try {
    const push = s.t.pushHistory.bind(s.t);
    s.t.pushHistory = (e) => {
      push(e);
      if (e.side === 'sell' && e.symbol === 'AAA') throw new Error('disk trouble after the record');
    };
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(r.json.state, 'stopped');
    assert.deepEqual(r.json.report.unknown.map((x) => x.symbol), ['AAA']);
    assert.match(r.json.report.unknown[0].reason, /interrupted by an error \(disk trouble after the record\)/);
    assert.deepEqual(r.json.report.notProcessed.map((x) => x.symbol), ['BBB', 'CCC']);
    assert.equal(r.json.report.sold.length, 0, 'never claimed as sold');
    assert.match(r.json.message, /The outcome for \$AAA is unknown\. I stopped and sold nothing more\. Check Positions and Telegram; nothing will be retried automatically\. Not processed \(stopped before their turn\): \$BBB, \$CCC\./);
    assert.equal(dashboardCalls(s), 1, 'one attempt, no retry');
    assert.deepEqual(s.soldSymbols(), ['AAA'], 'the trade record is kept');
    await sleep(500);
    assert.equal(dashboardCalls(s), 1);
    assert.deepEqual(s.open(), ['BBB', 'CCC']);
    assert.equal(activeSellAll(s.t, 'practice'), null, 'lock released');
  } finally {
    await s.close();
  }
});

test('O6: nothing left to sell is a confirmed failure with that reason', async () => {
  const s = await setup({ extra: { AAA: { amount: '0' } } });
  try {
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.deepEqual(r.json.report.failed.map((x) => [x.symbol, x.reason]), [['AAA', 'nothing left to sell']]);
    assert.deepEqual(r.json.report.sold.map((x) => x.symbol).sort(), ['BBB', 'CCC']);
    assert.match(r.json.message, /Not sold \(the sale failed, nothing happened\): \$AAA \(nothing left to sell\)\./);
  } finally {
    await s.close();
  }
});

test('O4/O8 (classifier): no result with an unexplained change is unknown; every live failure is unknown; a result is sold', () => {
  const M = randomAddress();
  const mk = (pos) => ({ book: () => ({ [M]: pos }) });
  const pos = { amount: '1000', sellFails: 1 };
  assert.equal(classify({ t: mk(pos), mode: 'practice', mint: M, pos, res: null, error: null, expect: { amount: '1000' }, failsBefore: 0 }).kind, 'failed');
  const changed = { amount: '400', sellFails: 0 };
  assert.equal(classify({ t: mk(changed), mode: 'practice', mint: M, pos: changed, res: null, error: null, expect: { amount: '1000' }, failsBefore: 0 }).kind, 'unknown', 'O4');
  const gone = { amount: '1000', sellFails: 1 };
  assert.equal(classify({ t: mk(undefined), mode: 'practice', mint: M, pos: gone, res: null, error: null, expect: { amount: '1000' }, failsBefore: 0 }).kind, 'unknown');
  assert.equal(classify({ t: mk(pos), mode: 'live', mint: M, pos, res: null, error: null, expect: { amount: '1000' }, failsBefore: 0 }).kind, 'unknown', 'O8: live failures are never "failed"');
  assert.equal(classify({ t: mk(pos), mode: 'practice', mint: M, pos, res: null, error: new Error('x'), expect: { amount: '1000' }, failsBefore: 0 }).kind, 'unknown');
  assert.equal(classify({ t: mk(pos), mode: 'practice', mint: M, pos, res: { sold: true }, error: null, expect: { amount: '1000' }, failsBefore: 0 }).kind, 'sold');
  assert.equal(classify({ t: mk(pos), mode: 'practice', mint: M, pos, res: { expectFailed: 'closed' }, error: null, expect: {}, failsBefore: 0 }).kind, 'alreadyClosed');
  assert.equal(classify({ t: mk(pos), mode: 'practice', mint: M, pos, res: { expectFailed: 'reopened' }, error: null, expect: {}, failsBefore: 0 }).kind, 'reopened');
  // The summary never turns unknown into failed or sold, and has no cost-derived figures.
  const text = describe({ sold: [], failed: [], unknown: [{ mint: M, symbol: 'X' }], alreadyClosed: [], reopened: [], notProcessed: [], openedDuringSale: [], notIncluded: [] }, { first: 'Sold 0 of the 1 position open.' });
  assert.match(text, /The outcome for \$X is unknown/);
  assert.doesNotMatch(text, /failed|%/);
});

// ------------------------------------------------------------------ one operation at a time

test('L1/L6: a second dashboard Sell all while one runs gets 409 with the running operation and starts nothing; IDs are unique', async () => {
  const s = await setup();
  try {
    s.rules.slow.set(s.M.AAA, 600);
    const first = s.api('/api/sell', { mode: 'practice', mint: 'all', requestId: 'req-A' });
    await waitFor(() => activeSellAll(s.t, 'practice') && s.calls.length >= 1, { what: 'operation running' });
    const n = s.calls.length;
    const second = await s.api('/api/sell', { mode: 'practice', mint: 'all', requestId: 'req-B' });
    assert.equal(second.status, 409);
    assert.match(second.json.error, /^"Sell all" is already running for practice \(operation [0-9a-f]{8}, started \d\d:\d\d:\d\d from the dashboard, 0 of 3 done\)\. Nothing new was started; its result will show when it finishes\.$/);
    assert.equal(second.json.inProgress.requestId, 'req-A');
    assert.match(second.json.inProgress.id, /^[0-9a-f-]{36}$/);
    assert.equal(s.calls.length, n, 'the second request made no sale call');
    const r = await first;
    assert.equal(r.json.sold, 3);
    assert.equal(r.json.id, second.json.inProgress.id);
    s.addPos('DDD');
    const third = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.notEqual(third.json.id, r.json.id);
  } finally {
    await s.close();
  }
});

test('L2: Telegram and the dashboard share the lock; a Telegram "Yes" refused as busy can be tapped again', async () => {
  const s = await setup();
  try {
    // Dashboard first: Telegram's "Yes" is refused and stays usable.
    const q = await s.tapFor('sa?:p', /Sell all 3 practice positions\?/);
    s.rules.slow.set(s.M.AAA, 700);
    const dash = s.api('/api/sell', { mode: 'practice', mint: 'all' });
    await waitFor(() => activeSellAll(s.t, 'practice'), { what: 'dashboard operation' });
    const busy = await s.tapFor(s.yesOf(q), /already running/);
    assert.match(busy.text, /"Sell all" is already running for practice \(operation [0-9a-f]{8}, started .* from the dashboard, \d of 3 done\)\. Nothing new was started/);
    await dash;
    const again = await s.tapFor(s.yesOf(q), /already sold|already used/);
    assert.doesNotMatch(again.text, /already used/, 'the refused button was not used up');
    // Telegram first: the panic button (dashboard) is refused.
    s.addPos('DDD');
    s.addPos('EEE');
    s.rules.slow.set(s.M.DDD, 700);
    const q2 = await s.tapFor('sa?:p', /Sell all 2 practice positions\?/);
    s.world.tap(s.yesOf(q2), 1);
    await waitFor(() => activeSellAll(s.t, 'practice')?.source === 'telegram', { what: 'telegram operation' });
    const panic = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(panic.status, 409);
    assert.match(panic.json.error, /from Telegram/);
    await waitFor(() => !activeSellAll(s.t, 'practice'), { what: 'telegram operation done', timeoutMs: 8000 });
    assert.deepEqual(s.open(), []);
  } finally {
    await s.close();
  }
});

test('L5: a live Sell all is refused by the safety lock before the operation lock, and sells nothing', async () => {
  const s = await setup();
  const hits = T.hits.length;
  try {
    s.rules.slow.set(s.M.AAA, 500);
    const pending = s.api('/api/sell', { mode: 'practice', mint: 'all' });
    await waitFor(() => activeSellAll(s.t, 'practice'), { what: 'practice operation' });
    const live = await s.api('/api/sell', { mode: 'live', mint: 'all' });
    assert.equal(live.status, 400, 'the lock, not "busy"');
    assert.match(live.json.error, /The bot will not sell live positions while the safety lock is active\. No sale was attempted\./);
    const n = s.calls.length;
    const direct = await runSellAll({ t: s.t, mode: 'live', scope: 'open-now', reason: 'x', source: 'dashboard' });
    assert.equal(direct.refused, 'live');
    assert.equal(s.calls.length, n, 'no sale call');
    await pending;
    assert.equal(T.hits.length, hits);
  } finally {
    await s.close();
  }
});

// ------------------------------------------------------------------ Telegram Sell all

test('B1/B2/R3 Telegram Sell all: a position bought again (before its turn, or while its turn waits) is not sold; newer positions are reported as not included', async () => {
  const s = await setup();
  try {
    const q = await s.tapFor('sa?:p', /Sell all 3 practice positions\?/);
    s.addPos('LATE'); // opened after the question
    s.rules.slow.set(s.M.AAA, 600);
    s.rules.slow.set(s.M.CCC, 600);
    const n = s.world.sent.length;
    s.world.tap(s.yesOf(q), 1);
    await waitFor(() => activeSellAll(s.t, 'practice') && s.calls.some((a) => a[1] === s.M.AAA), { what: 'telegram run on AAA' });
    await s.reopen('BBB'); // before its turn
    const other = s.realSell('practice', s.M.CCC, 1, 'copied sell'); // CCC busy when its turn comes …
    s.reopenAfterInFlight('CCC'); // … and bought again when that sale ends
    await waitFor(() => !activeSellAll(s.t, 'practice'), { what: 'run done', timeoutMs: 8000 });
    await other;
    await sleep(300);
    const replies = s.world.sent.slice(n).map((m) => m.text).join('\n---\n');
    assert.match(replies, REOPENED_TG);
    assert.match(replies, /\$BBB/);
    assert.match(replies, /\$CCC/);
    assert.match(replies, /Not included \(opened after the question\): \$LATE\. It is still open\./);
    assert.deepEqual(s.open(), ['BBB', 'CCC', 'LATE'], 'AAA sold; the new BBB, the new CCC and LATE kept');
  } finally {
    await s.close();
  }
});

// ------------------------------------------------------------------ single sales you confirm (after-wait check)

test('I1/I2: single Telegram sales (s? question, /sell N, /sell ADDRESS, an AI-prepared button) never sell a position bought again while they waited', async () => {
  for (const route of ['s?', '/sell N', '/sell ADDRESS', 'AI']) {
    const s = await setup({ symbols: ['AAA'] });
    try {
      // The other sale is held until this sale has started and is waiting behind it, so the
      // after-wait check is what refuses, on any computer at any speed (a fixed delay was not
      // enough on a busy Windows computer).
      let release;
      s.rules.hold.set(s.M.AAA, new Promise((r) => (release = r)));
      let yes = null;
      if (route === 's?') yes = await s.tapForEditedYes(`s?:p:a:${s.M.AAA}`);
      if (route === '/sell N') yes = s.yesOf(await s.ask('/sell 1', /Sell \$AAA/));
      if (route === 'AI') {
        s.bot.ai = { chat: async () => ({ text: 'Here you go.', actions: [{ kind: 'sell', mode: 'practice', mint: s.M.AAA, label: 'Sell $AAA' }] }), reset() {} };
        yes = s.yesOf(await s.ask('please sell AAA', /Here you go/));
      }
      const other = s.realSell('practice', s.M.AAA, 1, 'copied sell');
      s.reopenAfterInFlight('AAA');
      const n = s.world.sent.length;
      const c0 = s.calls.length;
      if (yes) s.world.tap(yes, 1);
      else s.world.say(`/sell ${s.M.AAA}`);
      // this sale has begun (it waits behind the other one, which is held), then the other one ends
      await waitFor(() => s.calls.slice(c0).some((a) => a[1] === s.M.AAA), { what: `${route}: this sale started`, timeoutMs: 6000 });
      assert.ok(s.t.inFlight.has(`practice:${s.M.AAA}`), `${route}: the other sale is still running`);
      release();
      await waitFor(() => s.sentAfter(n, REOPENED_TG).length, { what: `${route}: refused`, timeoutMs: 6000 });
      await other;
      assert.deepEqual(s.open(), ['AAA'], `${route}: the new position is kept`);
      assert.equal(s.soldSymbols().length, 1, `${route}: only the other sale`);
    } finally {
      await s.close();
    }
  }
});

test('I3: a single dashboard sale never sells a position bought again while it waited', async () => {
  const s = await setup({ symbols: ['AAA'] });
  try {
    s.rules.slow.set(s.M.AAA, 500);
    const openedAt = s.t.book('practice')[s.M.AAA].openedAt;
    const other = s.realSell('practice', s.M.AAA, 1, 'copied sell');
    s.reopenAfterInFlight('AAA');
    const r = await s.api('/api/sell', { mode: 'practice', mint: s.M.AAA, openedAt });
    await other;
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'That position is closed, and the coin was bought again since. Nothing was sold.');
    assert.deepEqual(s.open(), ['AAA']);
    // A normal single sale still works (I4).
    const now = s.t.book('practice')[s.M.AAA];
    const ok = await s.api('/api/sell', { mode: 'practice', mint: s.M.AAA, openedAt: now.openedAt });
    assert.deepEqual(ok.json, { sold: 1, tried: 1 });
  } finally {
    await s.close();
  }
});

test('I4/I5 (source): sales you confirm pass `expect`; automatic exits and copied sales do not', () => {
  const tr = fs.readFileSync(path.join(ROOT, 'src', 'trader.js'), 'utf8');
  const calls = tr.split('\n').filter((l) => /this\.sellPosition\(/.test(l));
  assert.ok(calls.length >= 6, 'copied sale, stop-loss, take-profit, ladder, trailing stop, missed sell');
  for (const l of calls) assert.doesNotMatch(l, /expect/, `automatic: ${l.trim()}`);
  const cmd = fs.readFileSync(path.join(ROOT, 'src', 'commands.js'), 'utf8');
  assert.match(cmd, /t\.sellPosition\(mode, c\.mint, 1, reason, \{ retries: 2, expect: \{ openedAt: c\.openedAt, buyTx: c\.buyTx \?\? null \} \}\)/);
  const dash = fs.readFileSync(path.join(ROOT, 'src', 'dashboard.js'), 'utf8');
  assert.match(dash, /t\.sellPosition\(mode, p\.mint, 1, 'you sold it from the dashboard', \{ retries: 2, expect \}\)/);
  const sa = fs.readFileSync(path.join(ROOT, 'src', 'sell-all.js'), 'utf8');
  assert.match(sa, /t\.sellPosition\(mode, c\.mint, 1, reason, \{ retries: 2, expect \}\)/);
});

// ------------------------------------------------------------------ dropped connection, refresh, restart (O7)

test('O7a: the browser disconnects mid-run; the bot finishes the operation, each position sold once, and the result can be fetched', async () => {
  const errors = [];
  const s = await setup({ log: { info() {}, warn() {}, error: (m) => errors.push(String(m)) } });
  try {
    for (const m of Object.values(s.M)) s.rules.slow.set(m, 400);
    const { req, done } = s.send('/api/sell', { mode: 'practice', mint: 'all', requestId: 'req-D' });
    done.catch(() => {});
    await waitFor(() => s.soldSymbols().length >= 1, { what: 'first sale', timeoutMs: 6000 });
    req.destroy(); // the page went away
    const st = await s.api('/api/sell-all/status', { requestId: 'req-D', mode: 'practice' });
    assert.equal(st.json.operation.state, 'running');
    assert.equal(st.json.operation.requestId, 'req-D');
    await waitFor(async () => (await s.api('/api/sell-all/status', { requestId: 'req-D' })).json.operation?.state === 'finished', { what: 'finished', timeoutMs: 8000 });
    const fin = (await s.api('/api/sell-all/status', { requestId: 'req-D' })).json;
    assert.match(fin.operation.message, /^Sold 3 of the 3 positions open\.$/);
    assert.deepEqual(s.soldSymbols().sort(), ['AAA', 'BBB', 'CCC'], 'each once');
    assert.equal(dashboardCalls(s), 3);
    assert.equal(activeSellAll(s.t, 'practice'), null);
    assert.equal((await s.api('/api/ping')).json.ok, true, 'the bot is still running');
    assert.deepEqual(errors.filter((e) => /dashboard/.test(e)), [], 'no dashboard error from answering a closed connection');
  } finally {
    await s.close();
  }
});

test('O7b/O7g: after a refresh the page finds the running operation by its saved request ID (or by mode), then its final report; nothing extra is sold', async () => {
  const s = await setup();
  try {
    for (const m of Object.values(s.M)) s.rules.slow.set(m, 300);
    const first = s.api('/api/sell', { mode: 'practice', mint: 'all', requestId: 'req-R' });
    await waitFor(() => activeSellAll(s.t, 'practice'), { what: 'running' });
    // A fresh page session with only the saved request ID:
    const st = (await s.api('/api/sell-all/status', { requestId: 'req-R', mode: 'practice' })).json;
    assert.equal(st.operation.state, 'running');
    assert.equal(st.botStartedAt, s.bot.startedAt);
    assert.equal(decide({ requestId: 'req-R', mode: 'practice', botStartedAt: s.bot.startedAt }, st).kind, 'running');
    // A page without the saved ID finds it by mode, and a new "Sell all" is told which one runs:
    const byMode = (await s.api('/api/sell-all/status', { mode: 'practice' })).json;
    assert.equal(byMode.active.requestId, 'req-R');
    const busy = await s.api('/api/sell', { mode: 'practice', mint: 'all', requestId: 'req-S' });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.inProgress.requestId, 'req-R');
    const r = await first;
    const fin = (await s.api('/api/sell-all/status', { requestId: 'req-R' })).json;
    assert.equal(fin.operation.state, 'finished');
    assert.equal(fin.operation.message, r.json.message);
    const d = decide({ requestId: 'req-R', mode: 'practice', botStartedAt: s.bot.startedAt }, fin);
    assert.deepEqual([d.kind, d.message, d.keep], ['done', r.json.message, false]);
    assert.equal(s.soldSymbols().length, 3, 'nothing extra');
  } finally {
    await s.close();
  }
});

test('O7c: the bot is killed mid-run and started again: the old request is unknown to the new bot, nothing is sold again, positions not reached stay open', { timeout: 60_000 }, async () => {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const rules = jupiterRules(world);
  const { root, mints } = prepareRoot(['AAA', 'BBB', 'CCC']);
  const startChild = async () => {
    const child = spawn(process.execPath, [path.join(HERE, 'dashboard-child.mjs'), JSON.stringify({ rootDir: root, env: { ...world.env } })], { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    await waitFor(() => out.includes('\n'), { what: 'child started', timeoutMs: 20000 });
    return { child, ...JSON.parse(out.split('\n')[0]) };
  };
  let a;
  let b;
  try {
    a = await startChild();
    for (const m of mints) rules.slow.set(m, 700);
    const call = request(`${a.url}api/sell`, { mode: 'practice', mint: 'all', requestId: 'req-K' });
    call.done.catch(() => {});
    const state = async (url) => (await request(`${url}api/state`).done).json;
    await waitFor(async () => (await state(a.url)).history.filter((h) => h.side === 'sell').length >= 1, { what: 'first sale in the killed bot', timeoutMs: 10000 });
    a.child.kill('SIGKILL');
    await new Promise((r) => a.child.once('exit', r));
    for (const m of mints) rules.slow.delete(m);
    b = await startChild();
    assert.notEqual(b.startedAt, a.startedAt);
    const st = (await request(`${b.url}api/sell-all/status`, { requestId: 'req-K', mode: 'practice' }).done).json;
    assert.equal(st.operation, null, 'the new bot has no record of it');
    assert.equal(st.active, null);
    assert.equal(st.botStartedAt, b.startedAt);
    assert.equal(decide({ requestId: 'req-K', mode: 'practice', botStartedAt: a.startedAt }, st).kind, 'restarted');
    const sellsAt = (await state(b.url)).history.filter((h) => h.side === 'sell').length;
    await sleep(2500);
    const after = await state(b.url);
    assert.equal(after.history.filter((h) => h.side === 'sell').length, sellsAt, 'nothing sold again');
    const open = after.positions.practice.map((p) => p.symbol);
    assert.ok(open.includes('CCC'), 'a position not reached is still open');
  } finally {
    a?.child.kill('SIGKILL');
    b?.child.kill('SIGKILL');
    world.close();
  }
});

test('O7e: a long Sell all is not cut off by the server: request time limits lowered to 2 s, a ~40-second run (8 positions, 5 s each) still returns its report', { timeout: 120_000 }, async () => {
  const symbols = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'];
  const s = await setup({ symbols });
  try {
    assert.equal(s.app.server.timeout, 0, 'no socket inactivity limit');
    s.app.server.headersTimeout = 2000;
    s.app.server.requestTimeout = 2000; // Node checks these every 30 s: a limit on the answer would end this request
    for (const m of Object.values(s.M)) s.rules.slow.set(m, 5000); // under the bot's own 8 s Jupiter limit
    const started = Date.now();
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.ok(Date.now() - started > 31_000, 'the run outlasted Node\'s 30 s check');
    assert.equal(r.status, 200);
    assert.match(r.json.message, /^Sold 8 of the 8 positions open\.$/);
    assert.deepEqual(s.soldSymbols().sort(), symbols, 'each sold once');
  } finally {
    await s.close();
  }
});

test('O7d/O7f: the page logic: one of four answers, never "completed" without the bot\'s report; the saved entry survives and is deleted only at the end', () => {
  const e = { requestId: 'r1', mode: 'practice', botStartedAt: 1000 };
  assert.deepEqual(decide(e, null), { kind: 'unreachable', message: TEXT.unreachable, keep: true });
  const running = decide(e, { botStartedAt: 1000, operation: { requestId: 'r1', state: 'running', done: 2, total: 5 } });
  assert.equal(running.kind, 'running');
  assert.match(running.message, /still running on the bot \(2 of 5 done\)/);
  assert.equal(running.keep, true);
  assert.deepEqual(decide(e, { botStartedAt: 1000, operation: { requestId: 'r1', state: 'finished', message: 'Sold 5 of the 5 positions open.' } }), { kind: 'done', message: 'Sold 5 of the 5 positions open.', keep: false });
  assert.deepEqual(decide(e, { botStartedAt: 1000, operation: { requestId: 'r1', state: 'stopped', message: 'The outcome for $X is unknown.' } }).kind, 'done');
  assert.equal(decide(e, { botStartedAt: 1000, operation: { requestId: 'r1', state: 'finished' } }).kind, 'noRecord', 'no report text: never "done"');
  assert.deepEqual(decide(e, { botStartedAt: 2000, operation: null }), { kind: 'restarted', message: TEXT.restarted, keep: false });
  assert.equal(decide(e, { botStartedAt: 1000, operation: null }).kind, 'noRecord');
  assert.equal(decide(e, { botStartedAt: 1000, operation: { requestId: 'other', state: 'finished', message: 'x' } }).kind, 'noRecord', "another request's report is not this one's");
  for (const k of ['restarted', 'unreachable', 'noRecord', 'lost']) assert.doesNotMatch(TEXT[k], /\bSold\b|finished|completed/);
  // Storage: per mode, survives (a new page reads it), deleted on request; storage errors are quiet.
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  assert.equal(saveEntry(store, 'practice', e), true);
  assert.ok(mem.has(`${KEY_PREFIX}practice`));
  assert.deepEqual(loadEntry(store, 'practice'), e);
  assert.equal(loadEntry(store, 'live'), null);
  clearEntry(store, 'practice');
  assert.equal(loadEntry(store, 'practice'), null);
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  assert.equal(saveEntry(broken, 'practice', e), false);
  assert.equal(loadEntry(broken, 'practice'), null);
  clearEntry(broken, 'practice');
  assert.equal(loadEntry(null, 'practice'), null);
  assert.notEqual(newRequestId(), newRequestId());
});

test('O7h (source): every page "Sell all" goes through api(), which saves the request ID before sending; the page follows saved requests when it loads', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  const api = ui.slice(ui.indexOf('async function api(path, body) {'), ui.indexOf('/** Asks the bot about a remembered "Sell all"'));
  assert.ok(api.indexOf('saveEntry(') > 0 && api.indexOf('saveEntry(') < api.indexOf('await fetch('), 'saved before sending');
  assert.match(api, /const sellAll = path === '\/api\/sell' && body\?\.mint === 'all'/);
  assert.match(api, /throw new Error\(SELL_TEXT\.lost\)/, 'a dropped connection says the outcome is unknown');
  assert.match(ui, /for \(const m of SELL_MODES\) if \(loadEntry\(sellStore\(\), m\)\) followSellAll\(m\);/);
  for (const re of [/api\('\/api\/sell', \{ mode: posTab, mint: 'all' \}\)/, /api\('\/api\/sell', \{ mode: S\.mode, mint: 'all' \}\)/, /mint: 'all', \.\.\.\(Array\.isArray\(a\.positions\)/]) assert.match(ui, re);
  assert.equal((ui.match(/fetch\(/g) ?? []).length, 2, 'only api() and the status check talk to the bot');
  const dash = fs.readFileSync(path.join(ROOT, 'src', 'dashboard.js'), 'utf8');
  assert.match(dash, /'\/sell-status\.js': \['sell-status\.js', 'text\/javascript; charset=utf-8'\]/);
});
