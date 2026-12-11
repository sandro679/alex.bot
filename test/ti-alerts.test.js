// Trader Intelligence, phase D: deterioration alerts (fire once, clear with a margin, at most 1 per
// trader per rule per 24 h and 10 per hour, never change copying) and the practice portfolio overview.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { AlertBook, RULES, decide } from '../src/ti/alerts.js';
import { portfolio, correlations } from '../src/ti/portfolio.js';
import { TraderIntel } from '../src/ti/service.js';
import { Ledger } from '../src/ti/ledger.js';
import { writeSnapshot } from '../src/ti/weekly.js';
import { weekStart, weekKey } from '../src/ti/time.js';
import { alertsText, weeklyText } from '../src/ui/ti-view.js';
import { createDashboardServer } from '../src/dashboard.js';
import { readXlsx } from './xlsx-reader.js';
import { tmpDir, quietLog, randomAddress } from './helpers.js';

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const NOW = Date.parse('2026-12-17T12:00:00Z'); // a Thursday

function writeBeats(dir, from, to) {
  const byFile = new Map();
  for (let t = from; t <= to; t += 2 * MIN) {
    const f = path.join(dir, `ledger-${new Date(t).toISOString().slice(0, 7)}.jsonl`);
    byFile.set(f, (byFile.get(f) ?? '') + `${JSON.stringify({ k: 'beat', t })}\n`);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of byFile) fs.appendFileSync(f, text);
}

/** One round trip per day, `daysAgo` each: buy 1 SOL, sell after `hold` for `back` SOL. */
function trips(L, w, list) {
  for (const { daysAgo, back, hold = H, tip = 0 } of list) {
    const t = NOW - daysAgo * D;
    const mint = `M${w.slice(0, 5)}${t}`;
    L.append({ k: 'swap', t, w, sig: `b${t}${w}`, side: 'buy', mint, amt: '1000', sol: 1, fee: 0.00001, tip });
    L.append({ k: 'swap', t: t + hold, w, sig: `s${t}${w}`, side: 'sell', mint, amt: '1000', sol: back, fee: 0.00001, tip: 0 });
  }
}
const days = (from, to, extra) => Array.from({ length: from - to + 1 }, (_, i) => ({ daysAgo: from - i, ...extra }));

function world(clock, traders, { positions = () => [] } = {}) {
  const dir = path.join(tmpDir(), 'ti');
  const sent = [];
  const ti = new TraderIntel({
    dir,
    now: () => clock.t,
    log: quietLog,
    getTraders: () => traders,
    getBotPositions: positions,
    quote: async (m, a) => Number(a) / 1e6,
    isWatching: () => true,
    notifyAlerts: (a) => sent.push(a),
  });
  return { dir, ti, sent, L: new Ledger(dir) };
}

test('TA1: an alert fires once, clears only past its margin, and fires again for the same trader and rule only after 24 h', () => {
  const clock = { t: NOW };
  const book = new AlertBook(path.join(tmpDir(), 'alerts.json'), { now: () => clock.t });
  const step = (v) => book.update([{ w: 'W', rule: 'drawdown', value: v }]);
  assert.deepEqual(step(20).fired, []);
  const f = step(26).fired;
  assert.equal(f.length, 1);
  assert.match(f[0].values, /26.*25.*15/);
  assert.deepEqual(step(30).fired, [], 'already active: no second alert');
  clock.t += H;
  assert.deepEqual(step(18).cleared, [], 'not cleared above 15%');
  assert.equal(step(14).cleared.length, 1);
  clock.t += H;
  assert.deepEqual(step(27).fired, [], 'fired less than 24 h ago: held back');
  clock.t = NOW + 25 * H;
  assert.equal(step(27).fired.length, 1);
  const log = book.list();
  assert.equal(log.length, 2);
  assert.equal(log[1].cleared, NOW + H, 'the first one shows when it cleared');
  assert.equal(log[0].cleared, null);
  assert.equal(decide(RULES.find((r) => r.id === 'inactive'), 6.9, true), 'clear', 'a new trade clears "inactive"');
  assert.equal(decide(RULES.find((r) => r.id === 'winRate'), 10, true), null, 'win rate clears only below 10 points');
  assert.equal(decide(RULES.find((r) => r.id === 'drawdown'), null, false), null, 'no figure: no decision');
  assert.deepEqual(RULES.map((r) => r.id), ['rankDrop', 'drawdown', 'winRate', 'copyability', 'costDrag', 'inactive', 'unpriced', 'dataGap']);
});

test('TA2: at most 10 alerts an hour reach Telegram; the rest are counted as "more on the dashboard"', () => {
  const clock = { t: NOW };
  const book = new AlertBook(path.join(tmpDir(), 'alerts.json'), { now: () => clock.t });
  const fire = (n, prefix) => book.update(Array.from({ length: n }, (_, i) => ({ w: `${prefix}${i}`, rule: 'drawdown', value: 50 }))).fired;
  let b = book.budget(fire(13, 'a'));
  assert.equal(b.send.length, 10);
  assert.equal(b.more, 3);
  clock.t += 30 * MIN;
  b = book.budget(fire(2, 'b'));
  assert.deepEqual([b.send.length, b.more], [0, 2]);
  clock.t += 31 * MIN;
  b = book.budget(fire(2, 'c'));
  assert.deepEqual([b.send.length, b.more], [2, 0]);
  assert.equal(book.list().length, 17, 'every alert is kept for the dashboard');
});

test('TA3: alerts survive a restart (no second alert for an active one); a damaged alerts file is copied aside and alerts start fresh', () => {
  const file = path.join(tmpDir(), 'alerts.json');
  const clock = { t: NOW };
  new AlertBook(file, { now: () => clock.t }).update([{ w: 'W', rule: 'unpriced', value: 40 }]);
  const again = new AlertBook(file, { now: () => clock.t });
  assert.deepEqual(again.update([{ w: 'W', rule: 'unpriced', value: 45 }]).fired, []);
  assert.equal(again.list().length, 1);
  fs.writeFileSync(file, '{"log": [ broken');
  const fresh = new AlertBook(file, { now: () => clock.t, log: quietLog });
  assert.deepEqual(fresh.list(), []);
  const aside = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('alerts.json.unreadable'));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8'), '{"log": [ broken');
});

test('TA4: each trader rule fires on its own figure; provisional traders raise none; alerts go out once, information only', async () => {
  const [A, B, C, Dw, F, G] = Array.from({ length: 6 }, () => randomAddress());
  const traders = [A, B, C, Dw, F, G].map((wallet, i) => ({ wallet, name: ['alpha', 'beta', 'gamma', 'delta', 'phi', 'golf'][i], addedAt: NOW - 60 * D }));
  const clock = { t: NOW };
  const w = world(clock, traders);
  writeBeats(w.dir, NOW - 40 * D, NOW);
  trips(w.L, A, [...days(10, 8, { back: 1.5 }), ...days(3, 1, { back: 0.1 })]); // drawdown 45% of deployed
  trips(w.L, B, days(3, 2, { back: 0.1 })); // provisional: 2 trades
  trips(w.L, C, days(13, 9, { back: 1.5 })); // inactive for ~9 days
  trips(w.L, Dw, [...days(27, 22, { back: 1.5 }), ...days(6, 1, { back: 0.9 })]); // win rate 100% -> 0%
  trips(w.L, F, [...days(25, 16, { back: 1.5 }), ...days(5, 1, { back: 1.5, tip: 0.05 })]); // cost drag jumps
  trips(w.L, G, [...days(26, 22, { back: 1.5 }), ...days(6, 2, { back: 1.5, hold: 5 * MIN })]); // too fast to copy
  w.L.append({ k: 'bot', t: NOW - 20 * D, w: G, side: 'buy', mint: 'X', sol: 0.1, gap: 1, lag: 300 });

  const fired = await w.ti.checkAlerts();
  const got = fired.map((a) => `${a.name}:${a.rule}`).sort();
  assert.deepEqual(got, ['alpha:drawdown', 'delta:winRate', 'gamma:inactive', 'golf:copyability', 'phi:costDrag']);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].alerts.length, 5);
  assert.equal(w.sent[0].more, 0);
  assert.deepEqual(await w.ti.checkAlerts(), [], 'still active: nothing new');
  assert.equal(w.sent.length, 1);
  const text = alertsText(w.sent[0]);
  assert.match(text, /alpha.*Drawdown/);
  assert.match(text, /never change copying/);
  assert.doesNotMatch(text, /<a |href/);
  assert.match(alertsText({ alerts: [{ name: '<x>', rule: 'inactive', values: 'v' }], more: 4 }), /&lt;x&gt;[\s\S]*4 more on the dashboard/);
  const view = w.ti.alertsView();
  assert.equal(view.active.length, 5);
  assert.ok(view.rules.every((r) => r.fires && r.clears), 'thresholds shown (read-only)');
  assert.match(view.note, /never change/);
});

test('TA5: a fall of 5 places against last week\'s snapshot raises "rank drop"', async () => {
  const wallets = Array.from({ length: 7 }, () => randomAddress());
  const E = wallets[6];
  const traders = wallets.map((wallet, i) => ({ wallet, name: `t${i}`, addedAt: NOW - 60 * D }));
  const clock = { t: NOW };
  const w = world(clock, traders);
  writeBeats(w.dir, NOW - 30 * D, NOW);
  for (const x of wallets) trips(w.L, x, days(12, 8, { back: x === E ? 0.8 : 1.5 }));
  const to = weekStart(NOW, 'Asia/Tbilisi');
  const key = weekKey(to - 1, 'Asia/Tbilisi');
  writeSnapshot(w.dir, key, { week: key, from: to - 7 * D, to, late: false, traders: wallets.map((x, i) => ({ wallet: x, rank: x === E ? 1 : i + 2, complete: true, observed: { netSol: 1 } })) });
  const fired = await w.ti.checkAlerts();
  const drop = fired.find((a) => a.rule === 'rankDrop');
  assert.equal(drop?.w, E);
  assert.match(drop.values, /6/);
  assert.equal(fired.filter((a) => a.rule === 'rankDrop').length, 1);
});

test('TA6: a data gap over an hour while the bot runs raises one alert for the whole bot; watching again clears it', async () => {
  const clock = { t: NOW };
  const w = world(clock, []);
  writeBeats(w.dir, NOW - D, NOW);
  clock.t = NOW + 30 * MIN;
  assert.deepEqual(await w.ti.checkAlerts(), [], 'not before the bot has run an hour');
  clock.t = NOW + 2 * H;
  const fired = await w.ti.checkAlerts();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].rule, 'dataGap');
  assert.equal(fired[0].w, null);
  w.L.append({ k: 'beat', t: clock.t });
  clock.t += MIN;
  await w.ti.checkAlerts();
  assert.equal(w.ti.alertsView().active.length, 0);
});

test('TP1: the practice portfolio: realized, still held and net kept apart; drawdown, exposure, overlap and contribution', () => {
  const rows = [
    { k: 'bot', t: NOW - 3 * D, w: 'A', side: 'buy', mint: 'X', sol: 0.1 },
    { k: 'bot', t: NOW - 2 * D, w: 'A', side: 'sell', mint: 'X', sol: 0.15, pnl: 0.05 },
    { k: 'bot', t: NOW - 2 * D, w: 'B', side: 'buy', mint: 'Y', sol: 0.1 },
    { k: 'bot', t: NOW - D, w: 'B', side: 'sell', mint: 'Y', sol: 0.02, pnl: -0.08 },
    { k: 'swap', t: NOW - D, w: 'A', side: 'sell', mint: 'Z', sol: 5 }, // the trader's own trade: not the portfolio
  ];
  const positions = [
    { w: 'A', mint: 'Q', costSol: 0.1, valueSol: 0.13 },
    { w: 'B', mint: 'Q', costSol: 0.1, valueSol: null },
    { w: 'B', mint: 'R', costSol: 0.2, valueSol: 0.1 },
  ];
  const p = portfolio({ rows, positions, from: NOW - 7 * D, to: NOW, tz: 'Asia/Tbilisi' });
  assert.ok(Math.abs(p.realizedSol - -0.03) < 1e-12);
  assert.ok(Math.abs(p.unrealizedSol - (0.03 - 0.1)) < 1e-12, 'priced held coins only');
  assert.equal(p.netComplete, false, 'one held coin has no price');
  assert.ok(Math.abs(p.pricedShare - 0.75) < 1e-12);
  assert.equal(p.buys, 2);
  assert.equal(p.sells, 2);
  assert.ok(Math.abs(p.maxDrawdownSol - 0.08 - 0.07) < 1e-12, 'peak +0.05, then -0.03 realized, then -0.10 with still held');
  assert.ok(Math.abs(p.worstDaySol - -0.08) < 1e-12);
  assert.ok(Math.abs(p.openCostSol - 0.4) < 1e-12);
  assert.ok(Math.abs(p.largestCoinShare - 0.5) < 1e-12);
  assert.deepEqual(p.overlap, [{ mint: 'Q', traders: 2 }]);
  assert.deepEqual(p.byTrader.map((t) => [t.w, Math.round(t.realizedSol * 100) / 100]), [['A', 0.05], ['B', -0.08]]);
  const empty = portfolio({ rows: [], positions: [], from: NOW - D, to: NOW, tz: 'Asia/Tbilisi' });
  assert.equal(empty.realizedSol, 0);
  assert.equal(empty.unrealizedSol, 0);
  assert.equal(empty.worstDaySol, null);
  assert.equal(correlations([]).tooEarly, true);
  const snaps = [1, -1, 2, -2, 3, -3].map((n, i) => ({ week: `2026-W${40 + i}`, traders: [{ wallet: 'A', complete: true, simulated: { netSol: n } }, { wallet: 'B', complete: true, simulated: { netSol: n * 2 } }] }));
  const c = correlations(snaps);
  assert.equal(c.tooEarly, false);
  assert.ok(Math.abs(c.pairs[0].r - 1) < 1e-9);
});

test('TP2: the portfolio and alerts reach the weekly snapshot, the Excel sheets and the dashboard', async () => {
  const A = randomAddress();
  const traders = [{ wallet: A, name: 'alpha', addedAt: NOW - 60 * D }];
  const cut = weekStart(NOW, 'Asia/Tbilisi') + 7 * D; // next Monday 00:00 Tbilisi
  const clock = { t: NOW };
  const w = world(clock, traders, { positions: (x) => (x === A ? [{ mint: 'Q', costSol: 0.1, valueSol: 0.12 }] : []) });
  writeBeats(w.dir, NOW - 20 * D, cut + 10 * MIN);
  trips(w.L, A, [...days(12, 10, { back: 1.5 }), ...days(3, 1, { back: 0.1 })]);
  w.L.append({ k: 'bot', t: NOW - D, w: A, side: 'buy', mint: 'Q', sol: 0.1, gap: 1, lag: 5 });
  w.L.append({ k: 'bot', t: NOW - 2 * D, w: A, side: 'sell', mint: 'P', sol: 0.2, pnl: 0.1 });
  await w.ti.checkAlerts(); // alpha: drawdown
  clock.t = cut + 10 * MIN;
  const snap = await w.ti.weekly();
  assert.equal(snap.traders[0].alerts.length, 1);
  assert.equal(snap.traders[0].alerts[0].rule, 'drawdown');
  assert.ok(Math.abs(snap.portfolio.realizedSol - 0.1) < 1e-12);
  assert.match(weeklyText(snap), /1 alert this week/);
  assert.match(weeklyText(snap), /Practice portfolio/);

  const pv = await w.ti.portfolioView();
  assert.ok(pv.week && pv.month && pv.diversification);
  assert.match(pv.note, /practice/i);

  const x = readXlsx((await w.ti.exportXlsx()).data);
  const po = x.sheets['Portfolio Overview'];
  assert.deepEqual(po[0].map((c) => c.value), ['Figure', 'This week', 'Last 4 weeks']);
  const realized = po.find((r) => /^Realized/.test(r[0].value));
  assert.equal(realized[2].type, 'n');
  assert.equal(realized[2].style, 1, 'SOL to 9 decimals');
  const buys = po.find((r) => r[0].value === 'Buys');
  assert.equal(buys[2].style, 0, 'a count is not shown as SOL');
  const al = x.sheets.Alerts;
  assert.equal(al.length, 2);
  assert.equal(al[1][4].value, 'Drawdown');

  const server = createDashboardServer({ log: quietLog, bot: { trader: {}, ti: w.ti } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = (p) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { host: `127.0.0.1:${port}`, 'x-alex-bot': '1', 'content-type': 'application/json' } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
  try {
    const a = await post('/api/ti/alerts');
    assert.equal(a.status, 200);
    assert.equal(a.json.recent[0].rule, 'drawdown');
    assert.equal(a.json.rules.length, 8);
    const p = await post('/api/ti/portfolio');
    assert.equal(p.status, 200);
    assert.ok(p.json.month.openCostSol > 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('TP3: the dashboard portfolio table keeps realized, still held and net apart and says "unavailable" for unpriced, never 0', async () => {
  const { portfolioTable } = await import('../src/ui/ti-view.js');
  const p = (o) => ({ realizedSol: 0.1, unrealizedSol: null, netSol: 0.1, netComplete: false, deployedSol: 1, buys: 2, sells: 1, maxDrawdownSol: 0, currentDrawdownSol: 0, worstDaySol: null, openCostSol: 0.2, pricedShare: 0, largestCoinShare: 1, overlap: [], byTrader: [], ...o });
  const rows = portfolioTable({ week: p(), month: p({ unrealizedSol: 0.05, netSol: 0.15, netComplete: true }) });
  const by = Object.fromEntries(rows.map((r) => [r[0], r.slice(1)]));
  assert.deepEqual(by['Realized (practice)'], ['+0.1 SOL', '+0.1 SOL']);
  assert.deepEqual(by['Still held now (practice)'], ['unavailable', '+0.05 SOL']);
  assert.deepEqual(by['Net (practice)'], ['+0.1 SOL (incomplete)', '+0.15 SOL']);
  assert.deepEqual(by['Worst day'], ['—', '—']);
});
