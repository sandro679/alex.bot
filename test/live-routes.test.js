// R1.3 LK1/LK2 (app level), DB1 and the dashboard part of L19. A running app (practice, fake world) with
// prepared practice and live positions. Every bot-executed live sale route — Telegram commands and
// buttons, AI-prepared buttons, the dashboard — is refused with the lock's message, recorded, and sells
// nothing; no stand-in is installed, so anything reaching the real live code would hit the tripwire
// (0 hits required). Dashboard sales are bound to the exact position (L19).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REFUSAL = /The bot will not sell live positions while the safety lock is active\. No sale was attempted\./;

function post(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function setup() {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const P = [randomAddress(), randomAddress()];
  const L = [randomAddress(), randomAddress()];
  const pos = (m, sym, i) => ({ mint: m, symbol: sym, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1, buyTx: sym.startsWith('L') ? `buy_${i}` : null });
  const state = { mode: 'practice', positions: { practice: { [P[0]]: pos(P[0], 'P1', 0), [P[1]]: pos(P[1], 'P2', 1) }, live: { [L[0]]: pos(L[0], 'L1', 2), [L[1]]: pos(L[1], 'L2', 3) } } };
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify(state));
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
  const t = app.ctx.bot.trader;
  const liveBefore = JSON.stringify(t.book('live'));
  return {
    world,
    app,
    t,
    P,
    L,
    liveBefore,
    api: (p, b) => post(`${app.url}${p.slice(1)}`, b),
    async tap(data) {
      world.tap(data, 1);
      await waitFor(() => world.updates.length === 0, { what: `tap ${data}` });
      await sleep(300);
    },
    async say(text) {
      world.say(text);
      await waitFor(() => world.updates.length === 0, { what: text });
      await sleep(300);
    },
    blocked: (kind) => (t.state.walletRecovery?.blockedExits ?? []).filter((b) => !kind || b.kind === kind),
    async close() {
      await app.stop();
      world.close();
    },
  };
}

test('LK1/LK2: every Telegram route to a live sale is refused, recorded and sells nothing (no stand-ins; 0 tripwire hits)', async () => {
  const s = await setup();
  const hits = T.hits.length;
  try {
    const before = s.world.sent.filter((m) => REFUSAL.test(m.text)).length;
    await s.say('/sell live all');
    await s.say(`/sell live ${s.L[0]}`);
    await s.say('/sell live 1');
    await s.tap(`s?:l:a:${s.L[0]}`);
    await s.tap(`s!:l:a:${s.L[1]}`);
    await s.tap('sa?:l');
    // A live sale confirmation record (e.g. prepared by the AI before the lock) is refused at the tap.
    const c = s.app.ctx.bot.commands;
    const id = c.createConfirm({ mode: 'live', coins: [{ mint: s.L[0], symbol: 'L1', openedAt: s.t.book('live')[s.L[0]].openedAt, buyTx: 'buy_2' }] });
    await s.tap(`sc!:${id}`);
    const refusals = s.world.sent.filter((m) => REFUSAL.test(m.text)).length - before;
    assert.ok(refusals >= 7, `each route answered with the refusal (${refusals})`);
    assert.equal(JSON.stringify(s.t.book('live')), s.liveBefore, 'the live positions are unchanged');
    assert.ok(s.blocked('manual').length >= 2, 'recorded as refused manual sales');
    assert.equal(T.hits.length, hits, 'nothing reached the real live code');
    assert.equal(s.t.state.mode, 'practice');
    // Practice still sells (unchanged).
    await s.say(`/sell ${s.P[0]}`);
    await waitFor(() => !s.t.book('practice')[s.P[0]], { what: 'practice sold' });
  } finally {
    await s.close();
  }
});

test('LK1/DB1: the dashboard refuses live sales and live mode; its safety data is read-only (no new controls, no secrets)', async () => {
  const s = await setup();
  const hits = T.hits.length;
  try {
    for (const body of [{ mode: 'live', mint: s.L[0], openedAt: s.t.book('live')[s.L[0]].openedAt }, { mode: 'live', mint: 'all' }]) {
      const r = await s.api('/api/sell', body);
      assert.equal(r.status, 400);
      assert.match(r.json.error, REFUSAL);
    }
    const m = await s.api('/api/mode', { mode: 'live', confirm: true });
    assert.match(m.json.error, /Live mode stays off while the safety lock is active\. Nothing was changed\./);
    assert.equal(JSON.stringify(s.t.book('live')), s.liveBefore);
    assert.equal(T.hits.length, hits);
    const st = (await s.api('/api/state')).json;
    assert.equal(st.safety.liveLock, true);
    assert.equal(st.safety.banner, 'Live trading is locked by the safety lock: live positions are watched, not bought or sold.');
    assert.ok(st.safety.hold, 'the live positions (recorded without the buying wallet) are held');
    assert.ok(st.safety.blockedExits.total >= 2);
    assert.doesNotMatch(JSON.stringify(st.safety), /secret|private|seed|apiKey/i);
    const src = fs.readFileSync(path.join(ROOT, 'src', 'dashboard.js'), 'utf8');
    assert.doesNotMatch(src, /case '\/api\/(safety|hold|unlock|markers|quarantine)/, 'no new control routes');
    const ui = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
    assert.match(ui, /🔒 Locked/);
    assert.doesNotMatch(ui, /phantom[^\n]*sell|sell[^\n]*phantom/i);
  } finally {
    await s.close();
  }
});

test('L19 (dashboard): a sale names its exact position; a stale or unbound one sells nothing; "Sell all" sells only the positions shown', async () => {
  const s = await setup();
  try {
    const p0 = s.t.book('practice')[s.P[0]];
    let r = await s.api('/api/sell', { mode: 'practice', mint: s.P[0] });
    assert.match(r.json.error, /isn't tied to one position/);
    assert.match(r.json.error, /Nothing was sold\. Refresh the page and try again\./, 'the refusal tells you to refresh the page');
    r = await s.api('/api/sell', { mode: 'practice', mint: s.P[0], openedAt: p0.openedAt - 1 });
    assert.match(r.json.error, /bought again since\. Nothing was sold/);
    assert.ok(s.t.book('practice')[s.P[0]], 'still open');
    // "Sell all" with the list shown (the AI-prepared button's request; the dashboard's own "Sell all"
    // and the panic button send no list, see decision 3 below): a position not on it is not sold.
    const shown = [{ mint: s.P[0], openedAt: p0.openedAt }];
    r = await s.api('/api/sell', { mode: 'practice', mint: 'all', positions: [...shown, { mint: s.P[1], openedAt: 1 }] });
    assert.equal(r.json.sold, 1);
    assert.equal(r.json.skipped, 1);
    assert.ok(!s.t.book('practice')[s.P[0]]);
    assert.ok(s.t.book('practice')[s.P[1]], 'the position not shown (stale binding) is kept');
  } finally {
    await s.close();
  }
});

test('L19 (dashboard AI buttons): an AI-prepared sell is bound to the position open then; after the coin is bought again it sells nothing', async () => {
  const s = await setup();
  try {
    const bot = s.app.ctx.bot;
    bot.ai = { chat: async () => ({ text: 'Here you go.', actions: [{ kind: 'sell', mode: 'practice', mint: s.P[1], label: 'Sell $P2' }, { kind: 'sell_all', mode: 'practice', label: 'Sell all' }] }), reset() {} };
    const reply = (await s.api('/api/ai/chat', { text: 'sell P2' })).json;
    const [one, all] = reply.actions;
    assert.equal(one.openedAt, s.t.book('practice')[s.P[1]].openedAt);
    assert.deepEqual(all.positions.map((p) => p.mint).sort(), [...s.P].sort());
    // The coin is sold elsewhere and bought again; the old AI button must not sell the new position.
    const old = s.t.book('practice')[s.P[1]];
    await s.t.sellPosition('practice', s.P[1], 1, 'copied sell');
    s.t.book('practice')[s.P[1]] = { ...old, openedAt: Date.now() + 5 };
    const r = await s.api('/api/sell', { mode: one.mode, mint: one.mint, openedAt: one.openedAt, buyTx: one.buyTx });
    assert.match(r.json.error, /bought again since/);
    assert.ok(s.t.book('practice')[s.P[1]]);
  } finally {
    await s.close();
  }
});

// R1.3 review decisions 3 and 4 (29 Nov). A practice position "bought after the page last refreshed":
// a copy of an open one under a new coin, opened now.
function addNewer(s, sym = 'P3') {
  const mint = randomAddress();
  s.t.book('practice')[mint] = { ...s.t.book('practice')[s.P[0]], mint, symbol: sym, openedAt: Date.now(), buyTx: null };
  return mint;
}

test('decision 3: the dashboard "Sell all" and the panic button sell every position open on the server at that moment, and the result counts against that', async () => {
  const s = await setup();
  const hits = T.hits.length;
  try {
    // The page sends no list; a position the page never saw (bought after its last refresh) is sold too.
    const newer = addNewer(s);
    const open = s.t.positionsList('practice').length;
    assert.equal(open, 3);
    const r = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(r.status, 200);
    assert.equal(r.json.sold, 3);
    assert.equal(r.json.tried, 3, 'counted against what was open on the server');
    assert.equal(r.json.message, 'Sold 3 of the 3 positions open.');
    assert.equal(r.json.notIncluded, undefined);
    assert.ok(!s.t.book('practice')[newer], 'the position the page never saw was sold');
    assert.equal(s.t.positionsList('practice').length, 0);
    // Nothing open: said plainly.
    const none = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(none.json.message, 'Nothing was open, so nothing was sold.');
    // Live is still refused by the lock, for every live position open now; nothing reaches live code.
    const live = await s.api('/api/sell', { mode: 'live', mint: 'all' });
    assert.equal(live.status, 400);
    assert.match(live.json.error, REFUSAL);
    assert.equal(JSON.stringify(s.t.book('live')), s.liveBefore);
    assert.equal(T.hits.length, hits);
    // The page: its own "Sell all" and the panic button send no list, and show the server's count.
    const ui = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
    assert.match(ui, /api\('\/api\/sell', \{ mode: posTab, mint: 'all' \}\), \(r\) => r\.message \?\?/, 'Sell all: no list, server message');
    assert.match(ui, /async function sellEverything[\s\S]*?api\('\/api\/sell', \{ mode: S\.mode, mint: 'all' \}\), \(r\) => `\$\{r\.message \?\?/, 'panic button: no list, server message');
    assert.doesNotMatch(ui, /mint: 'all', positions: (list|S\.positions)/, 'no browser snapshot sent by Sell all or the panic button');
  } finally {
    await s.close();
  }
});

test('decision 4: the AI "Sell all" button stays bound to the positions it showed; the result says how many were sold and that newer positions were not included', async () => {
  const s = await setup();
  try {
    const bot = s.app.ctx.bot;
    bot.ai = { chat: async () => ({ text: 'Here you go.', actions: [{ kind: 'sell_all', mode: 'practice', label: 'Sell all' }] }), reset() {} };
    const [all] = (await s.api('/api/ai/chat', { text: 'sell everything' })).json.actions;
    assert.deepEqual(all.positions.map((p) => p.mint).sort(), [...s.P].sort(), 'bound to the two positions shown');
    // A newer position opens after the answer; tapping the button sells only the two shown.
    const newer = addNewer(s);
    const r = await s.api('/api/sell', { mode: all.mode, mint: 'all', positions: all.positions });
    assert.equal(r.status, 200);
    assert.equal(r.json.sold, 2);
    assert.equal(r.json.shown, 2);
    assert.equal(r.json.notIncluded, 1);
    assert.equal(r.json.message, 'Sold 2 of the 2 positions shown in that answer. Newer positions were not included: 1 position opened after that answer is still open.');
    assert.ok(s.t.book('practice')[newer], 'the newer position is not sold');
    assert.ok(!s.t.book('practice')[s.P[0]] && !s.t.book('practice')[s.P[1]]);
  } finally {
    await s.close();
  }
});

test('decision 4: an AI "Sell all" whose shown position was bought again sells only what still matches, and says so', async () => {
  const s = await setup();
  try {
    const bot = s.app.ctx.bot;
    bot.ai = { chat: async () => ({ text: 'Here you go.', actions: [{ kind: 'sell_all', mode: 'practice', label: 'Sell all' }] }), reset() {} };
    const [all] = (await s.api('/api/ai/chat', { text: 'sell everything' })).json.actions;
    // P2 is sold elsewhere and bought again (a newer position of the same coin); P3 opens too.
    const old = s.t.book('practice')[s.P[1]];
    await s.t.sellPosition('practice', s.P[1], 1, 'copied sell');
    s.t.book('practice')[s.P[1]] = { ...old, openedAt: Date.now() + 5 };
    const newer = addNewer(s);
    const r = await s.api('/api/sell', { mode: all.mode, mint: 'all', positions: all.positions });
    assert.equal(r.json.sold, 1);
    assert.equal(r.json.skipped, 1);
    assert.equal(r.json.notIncluded, 2);
    assert.equal(r.json.message, 'Sold 1 of the 2 positions shown in that answer. 1 was already closed or bought again since, so I left it alone. Newer positions were not included: 2 positions opened after that answer are still open.');
    assert.ok(s.t.book('practice')[s.P[1]], 'the new P2 position is not sold');
    assert.ok(s.t.book('practice')[newer]);
    // The page: the AI button keeps the list it was given and shows the server's message.
    const ui = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
    assert.match(ui, /a\.kind === 'sell_all' \? \{ mode: a\.mode, mint: 'all', \.\.\.\(Array\.isArray\(a\.positions\) \? \{ positions: a\.positions \} : \{\}\) \}/);
    assert.match(ui, /api\('\/api\/sell', sell\), \(r\) => `\$\{r\?\.message \?\? 'Sold\.'\} Details in Telegram\.`/);
  } finally {
    await s.close();
  }
});
