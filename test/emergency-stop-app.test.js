// Step 4e (approved 9 Dec): the emergency stop in the running app: Telegram, the dashboard, a restart,
// the backlog and a running "Sell all". Practice only (fake world); the tripwire is on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { runSellAll } from '../src/sell-all.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function call(url, body) {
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

const posOf = (m, sym, i) => ({ mint: m, symbol: sym, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1, buyTx: null });

async function setup({ symbols = ['AAA', 'BBB', 'CCC'] } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const slow = new Map();
  world.intercept = async (kind, method, p) => {
    if (kind === 'jupiter' && method === 'order' && slow.has(p.inputMint)) await sleep(slow.get(p.inputMint));
    return undefined;
  };
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const mints = symbols.map(() => randomAddress());
  const practice = Object.fromEntries(mints.map((m, i) => [m, posOf(m, symbols[i], i)]));
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ mode: 'practice', positions: { practice, live: {} } }));
  const M = Object.fromEntries(symbols.map((s, i) => [s, mints[i]]));
  const s = {
    world,
    root,
    M,
    slow,
    app: null,
    async start() {
      s.app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
      await waitFor(() => s.app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
      s.app.ctx.bot.trader.sellRetryMs = 10;
      return s;
    },
    get t() {
      return s.app.ctx.bot.trader;
    },
    get cmds() {
      return s.app.ctx.bot.commands;
    },
    api: (p, b) => call(`${s.app.url}${p.slice(1)}`, b),
    open: () => s.t.positionsList('practice').map((p) => p.symbol).sort(),
    sold: () => (s.t.state.history ?? []).filter((h) => h.side === 'sell' && h.mode === 'practice').map((h) => h.symbol),
    async ask(text, re) {
      const n = world.sent.length;
      world.say(text);
      return waitFor(() => world.sent.slice(n).find((m) => re.test(m.text)), { what: `reply to ${text}` });
    },
    async tap(data, re) {
      const n = world.sent.length;
      world.tap(data, 1);
      return waitFor(() => world.sent.slice(n).find((m) => re.test(m.text)), { what: `reply to ${data}` });
    },
    button: (msg, prefix) => world.buttons(msg).find((b) => b.callback_data.startsWith(prefix))?.callback_data,
    onDisk: () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'state.json'), 'utf8')),
    async close() {
      await s.app?.stop();
      world.close();
    },
  };
  return s.start();
}

test('A1: /stop turns it on at once (no confirmation), says what is stopped and what is kept, and saves it', async () => {
  const s = await setup();
  try {
    const msg = await s.ask('/stop', /EMERGENCY STOP is on/);
    assert.match(msg.text, /Copy buys, automatic exits .* and all AI actions are stopped/);
    assert.match(msg.text, /positions are kept exactly as they are/);
    assert.match(msg.text, /sell a position by hand: one at a time/);
    assert.ok(s.button(msg, 'es?'), 'a resume button (step 1)');
    assert.ok(s.t.emergencyStop());
    assert.equal(s.onDisk().emergencyStop.source, 'Telegram');
    assert.deepEqual(s.open(), ['AAA', 'BBB', 'CCC'], 'nothing sold');
  } finally {
    await s.close();
  }
});

test('A2: /resume and the ▶️ Resume buys button do not lift the stop', async () => {
  const s = await setup();
  try {
    await s.ask('/stop', /EMERGENCY STOP is on/);
    await s.ask('/resume', /\/resume and ▶️ Resume buys don't lift it/);
    await s.tap('pause:0', /don't lift it/);
    assert.ok(s.t.emergencyStop(), 'still on');
    const r = await s.api('/api/pause', { paused: false });
    assert.equal(r.json.emergencyStop, true, 'the dashboard says so too');
    assert.ok(s.t.emergencyStop());
  } finally {
    await s.close();
  }
});

test('A3: resuming takes two taps: the offer (with what would be sold), then its own Yes, once', async () => {
  const s = await setup();
  try {
    await s.ask('/stop', /EMERGENCY STOP is on/);
    const offer = await s.tap('es?', /Resume all automatic trading\?/);
    assert.match(offer.text, /Positions held: 3/);
    const yes = s.button(offer, 'es!:');
    assert.ok(yes);
    await s.tap('es-', /stays on/);
    assert.ok(s.t.emergencyStop(), '"Keep the stop on" keeps it');
    await s.tap('es!:wrong', /not the current one/);
    assert.ok(s.t.emergencyStop());
    await s.tap(yes, /Emergency stop lifted/);
    assert.equal(s.t.emergencyStop(), null);
    await s.ask('/stop', /EMERGENCY STOP is on/);
    await s.tap(yes, /not the current one/);
    assert.ok(s.t.emergencyStop(), 'an old Yes cannot lift a new stop');
  } finally {
    await s.close();
  }
});

test('A4: during the stop, a sell button from before the stop, an AI-made one, an expired one and "sell all" sell nothing', async () => {
  const s = await setup();
  try {
    const before = await s.ask('/sell 1', /Sell \$AAA/);
    const oldYes = s.button(before, 'sc!');
    await s.ask('/stop', /EMERGENCY STOP is on/);
    await s.tap(oldYes, /from before the emergency stop/);
    const pos = s.t.book('practice')[s.M.BBB];
    const aiId = s.cmds.createConfirm({ mode: 'practice', coins: [{ mint: pos.mint, symbol: 'BBB', openedAt: pos.openedAt, buyTx: null }], by: 'ai' });
    await s.tap(`sc!:${aiId}`, /prepared by the AI/);
    const old = s.cmds.createConfirm({ mode: 'practice', coins: [{ mint: pos.mint, symbol: 'BBB', openedAt: pos.openedAt, buyTx: null }] });
    // made during the stop, 11 minutes ago (the stop began 12 minutes ago)
    s.cmds.confirms()[old].at = s.t.now() - 11 * 60_000;
    s.t.state.emergencyStop.at = s.t.now() - 12 * 60_000;
    await s.tap(`sc!:${old}`, /expired \(10 minutes/);
    const all = s.cmds.createConfirm({ mode: 'practice', coins: s.t.positionsList('practice').map((p) => ({ mint: p.mint, symbol: p.symbol, openedAt: p.openedAt, buyTx: null })), all: true });
    await s.tap(`sc!:${all}`, /sell positions one at a time/);
    await s.ask('/sell all', /./);
    await sleep(300);
    assert.deepEqual(s.open(), ['AAA', 'BBB', 'CCC'], 'nothing was sold');
    assert.deepEqual(s.sold(), []);
  } finally {
    await s.close();
  }
});

test('A5: during the stop, a fresh manual sale of one position (its own confirmation) works', async () => {
  const s = await setup();
  try {
    await s.ask('/stop', /EMERGENCY STOP is on/);
    const q = await s.ask('/sell 1', /Sell \$AAA/);
    assert.match(q.text, /manual sale of this one position/);
    await s.tap(s.button(q, 'sc!'), /SOLD/);
    assert.deepEqual(s.open(), ['BBB', 'CCC']);
    assert.ok(s.t.emergencyStop(), 'the stop stays on');
  } finally {
    await s.close();
  }
});

test('A6: the dashboard: stop with one click; a sale needs the stop-bound confirmation; sell all is refused; resume needs the offer and a confirmation', async () => {
  const s = await setup();
  try {
    const r = await s.api('/api/emergency-stop', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.saved, true);
    const st = (await s.api('/api/state')).json;
    assert.equal(st.emergencyStop.at, r.json.at);
    assert.equal(st.emergencyStop.held, 3);
    await waitFor(() => s.world.sent.some((m) => /EMERGENCY STOP is on/.test(m.text)), { what: 'Telegram told' });
    const p = s.t.book('practice')[s.M.AAA];
    const plain = await s.api('/api/sell', { mode: 'practice', mint: p.mint, openedAt: p.openedAt });
    assert.equal(plain.status, 409, 'a sale without the stop-bound confirmation');
    const wrong = await s.api('/api/sell', { mode: 'practice', mint: p.mint, openedAt: p.openedAt, manualDuringStop: true, stopAt: 1 });
    assert.equal(wrong.status, 409, 'a confirmation for another stop');
    const all = await s.api('/api/sell', { mode: 'practice', mint: 'all' });
    assert.equal(all.status, 409);
    assert.deepEqual(s.open(), ['AAA', 'BBB', 'CCC']);
    const noToken = await s.api('/api/sell', { mode: 'practice', mint: p.mint, openedAt: p.openedAt, manualDuringStop: true, stopAt: r.json.at });
    assert.equal(noToken.status, 409, 'the flag alone is not enough (review M1)');
    const c = (await s.api('/api/sell/confirm', { mode: 'practice', mint: p.mint, openedAt: p.openedAt })).json;
    const ok = await s.api('/api/sell', { mode: 'practice', mint: p.mint, openedAt: p.openedAt, manualDuringStop: true, stopAt: r.json.at, confirmId: c.id });
    assert.equal(ok.status, 200);
    assert.deepEqual(s.open(), ['BBB', 'CCC']);
    const offer = (await s.api('/api/emergency-stop/offer', {})).json;
    assert.equal((await s.api('/api/emergency-stop/resume', { id: offer.id })).status, 400, 'needs the explicit confirmation');
    assert.equal((await s.api('/api/emergency-stop/resume', { id: 'guess', confirm: true })).status, 409);
    assert.ok(s.t.emergencyStop());
    assert.equal((await s.api('/api/emergency-stop/resume', { id: offer.id, confirm: true })).status, 200);
    assert.equal(s.t.emergencyStop(), null);
  } finally {
    await s.close();
  }
});

test('A7: a restart keeps the stop: the startup notice says so, and nothing automatic starts', async () => {
  const s = await setup();
  try {
    await s.ask('/stop', /EMERGENCY STOP is on/);
    await s.app.stop();
    const n = s.world.sent.length;
    await s.start();
    assert.ok(s.t.emergencyStop(), 'still on after the restart');
    await waitFor(() => s.world.sent.slice(n).some((m) => /The emergency stop is ON/.test(m.text)), { what: 'startup notice' });
  } finally {
    await s.close();
  }
});

test('A8: /stop sent while the bot was off is applied at the start, whatever its age', async () => {
  const s = await setup();
  try {
    await s.app.stop();
    s.world.say('/stop', OWNER, {}, { ageSec: 600 });
    await s.start();
    await waitFor(() => s.t.emergencyStop(), { what: 'stopped from the backlog' });
  } finally {
    await s.close();
  }
});

test('A9: a stop during a running "Sell all" ends it: the positions not reached are not sold', async () => {
  const s = await setup();
  try {
    s.slow.set(s.M.AAA, 400);
    const t = s.t;
    const coins = t.positionsList('practice').map((p) => ({ mint: p.mint, symbol: p.symbol, openedAt: p.openedAt, buyTx: null }));
    const run = runSellAll({ t, mode: 'practice', scope: 'bound', coins, reason: 'test', source: 'test' });
    await sleep(100);
    t.startEmergencyStop({ source: 'test' });
    const { report } = await run;
    assert.equal(report.notProcessed.length >= 1, true, 'the rest was not processed');
    assert.ok(s.open().length >= 1, 'not everything was sold');
    assert.equal(report.sold.length + report.notProcessed.length, 3);
    const again = await runSellAll({ t, mode: 'practice', scope: 'bound', coins, reason: 'test', source: 'test' });
    assert.equal(again.refused, 'emergency-stop');
  } finally {
    await s.close();
  }
});

test('A10: the AI cannot stop or resume: no such tool exists, and while stopped it can only read', async () => {
  const s = await setup();
  try {
    const box = s.app.ctx.bot.toolbox;
    const names = box.definitions.map((d) => d.name);
    assert.ok(!names.some((n) => /stop|emergency|resume/i.test(n)), `no stop or resume tool: ${names.join(', ')}`);
    await s.ask('/stop', /EMERGENCY STOP is on/);
    for (const name of ['set_paused', 'change_setting', 'add_wallet', 'prepare_sell']) {
      const r = await box.run(name, { paused: false, setting: 'buy', value: '0.1', address: randomAddress(), mint: s.M.AAA }, []);
      assert.match(r.error ?? '', /emergency stop is on/, name);
    }
    assert.ok(s.t.emergencyStop());
  } finally {
    await s.close();
  }
});

test('A11 (source): the page: one-click stop; during the stop no "Sell all", AI sale buttons disabled, a manual sale names this stop, resume is two steps', () => {
  const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  const head = UI.slice(UI.indexOf('function renderHead('), UI.indexOf('function renderHead(') + 1800);
  const stopped = head.slice(head.indexOf('if (S.emergencyStop) {'), head.indexOf('} else {', head.indexOf('if (S.emergencyStop) {')));
  assert.match(stopped, /Resume automatic trading…/);
  assert.doesNotMatch(stopped, /sellEverything/, 'no "Sell all" during the stop');
  const stopUi = UI.slice(UI.indexOf('async function emergencyStopUi('), UI.indexOf('async function resumeFromStopUi('));
  assert.match(stopUi, /api\('\/api\/emergency-stop', \{\}\)/);
  assert.doesNotMatch(stopUi, /modal\(/, 'stopping needs no confirmation');
  const resume = UI.slice(UI.indexOf('async function resumeFromStopUi('), UI.indexOf('async function resumeFromStopUi(') + 1500);
  assert.match(resume, /\/api\/emergency-stop\/offer/);
  assert.match(resume, /requireCheck:/);
  assert.match(resume, /\/api\/emergency-stop\/resume', \{ id: offer\.id, confirm: true \}/);
  const sellOne = UI.slice(UI.indexOf('async function sellOne('), UI.indexOf('async function emergencyStopUi('));
  assert.match(sellOne, /\/api\/sell\/confirm/);
  assert.match(sellOne, /manualDuringStop: true, stopAt: stop\.at, confirmId: confirm\.id/);
  assert.match(UI, /if \(S\.emergencyStop\) return btn\(`🛑 \$\{a\.label\}`, 'ghost sm', null, \{ disabled: true/);
});

test('A12 (review H2): during the stop, /sell ADDRESS asks first (a new single-use confirmation) instead of selling at once', async () => {
  const s = await setup();
  try {
    await s.ask('/stop', /EMERGENCY STOP is on/);
    const q = await s.ask(`/sell ${s.M.AAA}`, /Sell \$AAA/);
    await sleep(200);
    assert.deepEqual(s.open(), ['AAA', 'BBB', 'CCC'], 'not sold by the command itself');
    assert.match(q.text, /manual sale of this one position/);
    await s.tap(s.button(q, 'sc!'), /SOLD/);
    assert.deepEqual(s.open(), ['BBB', 'CCC']);
  } finally {
    await s.close();
  }
});

test('A13 (review L2): a 🛑 tap that arrived while the bot was off is applied at the start', async () => {
  const s = await setup();
  try {
    await s.app.stop();
    s.world.tap('estop', 1);
    await s.start();
    await waitFor(() => s.t.emergencyStop(), { what: 'stopped from the backlog tap' });
    assert.equal(s.t.emergencyStop().source, 'Telegram button');
  } finally {
    await s.close();
  }
});

test('A14 (review L4): the team view shows the exit checker as stopped during the stop', async () => {
  const s = await setup();
  try {
    const { teamStatus } = await import('../src/team.js');
    await s.ask('/stop', /EMERGENCY STOP is on/);
    const exits = teamStatus(s.app.ctx.bot).find((x) => x.id === 'exits');
    assert.equal(exits.status, 'off');
    assert.match(exits.detail, /emergency stop is on/);
  } finally {
    await s.close();
  }
});
