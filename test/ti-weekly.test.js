// Trader Intelligence, phase B: weekly snapshots (Monday 00:00 Tbilisi, written once with exclusive
// create, checksummed, never rewritten), the per-trader weekly report with its comparisons, the
// Telegram summary through the outbox, and the dashboard's read-only week view.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { TraderIntel } from '../src/ti/service.js';
import { Ledger } from '../src/ti/ledger.js';
import { writeSnapshot, readSnapshot, listWeeks, weeklyConsistency } from '../src/ti/weekly.js';
import { weeklyText, weekRow, WEEK_COLUMNS } from '../src/ui/ti-view.js';
import { createDashboardServer } from '../src/dashboard.js';
import { tmpDir, quietLog, randomAddress } from './helpers.js';

const H = 3_600_000;
const D = 24 * H;
const CUT = Date.parse('2026-12-20T20:00:00Z'); // Monday 21 Dec 00:00 Tbilisi: the end of 2026-W51
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);

function writeBeats(dir, from, to) {
  const byFile = new Map();
  for (let t = from; t <= to; t += 2 * 60_000) {
    const f = path.join(dir, `ledger-${new Date(t).toISOString().slice(0, 7)}.jsonl`);
    byFile.set(f, (byFile.get(f) ?? '') + `${JSON.stringify({ k: 'beat', t })}\n`);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of byFile) fs.appendFileSync(f, text);
}

/** One round trip a day from `start`: buy for 1 SOL, sell an hour later for `back` SOL. */
function roundTrips(L, w, start, backs) {
  backs.forEach((back, i) => {
    const t = start + i * D + 2 * H;
    const mint = `M${w.slice(0, 6)}${t}`;
    L.append({ k: 'swap', t, w, sig: `b${t}${w}`, side: 'buy', mint, amt: '1000', sol: 1, fee: 0.00001, tip: 0 });
    L.append({ k: 'swap', t: t + H, w, sig: `s${t}${w}`, side: 'sell', mint, amt: '1000', sol: back, fee: 0.00001, tip: 0 });
  });
}

function world(clock, traders) {
  const dir = path.join(tmpDir(), 'ti');
  const notices = [];
  const quotes = [];
  const ti = new TraderIntel({
    dir,
    now: () => clock.t,
    log: quietLog,
    getTraders: () => traders,
    getBotPositions: () => [],
    quote: async (mint, amount) => {
      quotes.push(mint);
      return Number(amount) / 1e6;
    },
    isWatching: () => true,
    notify: (snap) => notices.push(snap),
  });
  return { dir, ti, notices, quotes, L: new Ledger(dir) };
}

test('TW1: a weekly snapshot is written once (exclusive create), checksummed and never rewritten; a damaged one is set aside, not deleted', () => {
  const dir = tmpDir();
  const r1 = writeSnapshot(dir, '2026-W51', { week: '2026-W51', traders: [{ wallet: 'x', n: 1 }] });
  assert.equal(r1.written, true);
  const text = fs.readFileSync(r1.file, 'utf8');
  assert.match(text, /"checksum":"[0-9a-f]{64}"/);
  const r2 = writeSnapshot(dir, '2026-W51', { week: '2026-W51', traders: [] });
  assert.equal(r2.written, false);
  assert.equal(fs.readFileSync(r1.file, 'utf8'), text, 'never rewritten');
  assert.deepEqual(readSnapshot(dir, '2026-W51').snap.traders, [{ wallet: 'x', n: 1 }]);
  assert.deepEqual(listWeeks(dir), ['2026-W51']);
  const weeks = path.join(dir, 'weeks');
  assert.deepEqual(fs.readdirSync(weeks).filter((f) => f !== '2026-W51.json'), [], 'no temp files left behind');
  // damaged on disk: reported, copied aside once, and the file itself is kept
  fs.writeFileSync(r1.file, text.replace('"n":1', '"n":2'));
  const bad = readSnapshot(dir, '2026-W51');
  assert.equal(bad.corrupt, true);
  assert.equal(bad.snap, undefined);
  readSnapshot(dir, '2026-W51');
  assert.equal(fs.readdirSync(weeks).filter((f) => f.includes('unreadable')).length, 1, 'set aside once');
  assert.ok(fs.existsSync(r1.file), 'the damaged file is kept');
  assert.equal(readSnapshot(dir, '2026-W99'), null);
  assert.throws(() => writeSnapshot(dir, '../x', {}), /week/);
});

test('TW2: on time after the cut-off, last week is frozen per trader: observed and simulated apart, rank and change, vs last week and the 4-week average', async () => {
  const [A, B, C] = [randomAddress(), randomAddress(), randomAddress()];
  const traders = [
    { wallet: A, name: 'alpha', addedAt: CUT - 60 * D },
    { wallet: B, name: 'beta', addedAt: CUT - 60 * D },
    { wallet: C, name: 'gamma', addedAt: CUT - 3 * D }, // copied since Thursday: its week is incomplete
  ];
  const clock = { t: CUT - 7 * D + 10 * 60_000 };
  const w = world(clock, traders);
  writeBeats(w.dir, CUT - 40 * D, CUT + 10 * 60_000);
  roundTrips(w.L, A, CUT - 14 * D, [1.2, 1.2]); // W50: +0.4
  roundTrips(w.L, B, CUT - 14 * D, [0.9]); // W50: -0.1
  roundTrips(w.L, A, CUT - 7 * D, [1.5, 1.5, 1.5]); // W51: +1.5
  roundTrips(w.L, B, CUT - 7 * D, [0.7, 0.7]); // W51: -0.6
  roundTrips(w.L, C, CUT - 2 * D, [1.1]);
  w.L.append({ k: 'swap', t: CUT - 2 * H, w: A, sig: 'held', side: 'buy', mint: 'HELD', amt: '500000', sol: 0.4, fee: 0, tip: 0 });

  const w50 = await w.ti.weekly();
  assert.equal(w50.week, '2026-W50');
  clock.t = CUT + 10 * 60_000;
  const snap = await w.ti.weekly();
  assert.equal(snap.week, '2026-W51');
  assert.equal(snap.from, CUT - 7 * D);
  assert.equal(snap.to, CUT);
  assert.equal(snap.late, false);
  assert.equal(await w.ti.weekly(), null, 'written once');
  assert.deepEqual(w.notices.map((s) => s.week), ['2026-W50', '2026-W51'], 'one Telegram summary per week');
  assert.deepEqual(readSnapshot(w.dir, '2026-W51').snap, snap, 'what was sent is what was saved');

  const by = Object.fromEntries(snap.traders.map((t) => [t.name, t]));
  const a = by.alpha;
  near(a.observed.realizedSol, 1.5 - 6 * 0.00001, 'alpha realized');
  near(a.observed.unrealizedSol, 0.1, 'alpha held coin, valued at the cut-off');
  near(a.observed.netSol, 1.6 - 6 * 0.00001, 'alpha net');
  assert.equal(a.observed.finished, 3);
  assert.equal(a.observed.winRate, 1);
  assert.equal(a.simulated.netSol, null, 'no practice copies: simulated stays apart and empty');
  assert.equal(a.rank, 1);
  assert.equal(a.rankChange, 0);
  near(a.vsLastWeek.netSol, 1.6 - 0.4 - 2 * 0.00001, 'alpha vs last week');
  assert.equal(a.vs4WeekAvg.weeks, 1);
  near(a.vs4WeekAvg.avgSol, 0.4 - 4 * 0.00001, 'alpha 4-week average');
  assert.equal(a.complete, true);
  assert.equal(by.beta.rankChange, 2 - by.beta.rank);
  near(by.beta.observed.netSol, -0.6 - 4 * 0.00001, 'beta net');
  assert.equal(by.gamma.complete, false, 'copied mid-week: incomplete, never filled in');
  assert.equal(by.gamma.vsLastWeek.netSol, null);
  assert.deepEqual(w.quotes, ['HELD']);
  assert.equal(listWeeks(w.dir).join(), '2026-W50,2026-W51');
  assert.match(snap.note, /never change buy sizes/);
});

test('TW3: a snapshot taken late or over a gap says so: held coins unavailable, no frozen rank, incomplete; no snapshot for a week the bot never watched', async () => {
  const A = randomAddress();
  const clock = { t: CUT + 3 * H };
  const w = world(clock, [{ wallet: A, name: 'alpha', addedAt: CUT - 60 * D }]);
  writeBeats(w.dir, CUT - 20 * D, CUT - 30 * H); // the PC slept from Saturday evening
  roundTrips(w.L, A, CUT - 7 * D, [1.5, 1.5]);
  w.L.append({ k: 'swap', t: CUT - 2 * D, w: A, sig: 'held', side: 'buy', mint: 'HELD', amt: '500000', sol: 0.4, fee: 0, tip: 0 });
  const snap = await w.ti.weekly();
  assert.equal(snap.late, true);
  assert.deepEqual(w.quotes, [], 'no prices from after the cut-off');
  const a = snap.traders[0];
  assert.equal(a.observed.unrealizedSol, null);
  assert.equal(a.observed.netComplete, false);
  near(a.observed.realizedSol, 1 - 4 * 0.00001, 'what was sold still counts');
  assert.equal(a.rank, null);
  assert.equal(a.complete, false);
  assert.equal(w.notices.length, 1);

  const fresh = world({ t: CUT + 30 * 60_000 }, [{ wallet: A, name: 'alpha', addedAt: CUT }]);
  writeBeats(fresh.dir, CUT + 5 * 60_000, CUT + 30 * 60_000); // installed after the cut-off
  assert.equal(await fresh.ti.weekly(), null);
  assert.deepEqual(listWeeks(fresh.dir), []);
});

test('TW4: the weekly text and table: top 5 and bottom 3, simulated labelled, names escaped, unavailable never 0, information only', () => {
  const t = (rank, name, net) => ({ wallet: `W${rank}`, name, rank, rankChange: rank === 1 ? 2 : null, complete: rank !== 9, coverage: 1, observed: { netSol: net, netComplete: true, finished: 2, winRate: 0.5, costDragPct: 1, best: null, worst: null }, simulated: { netSol: rank === 1 ? 0.25 : null }, risk: { maxDrawdownPct: null }, vsLastWeek: { netSol: null }, vs4WeekAvg: { avgSol: null, weeks: 0 } });
  const snap = { week: '2026-W51', from: CUT - 7 * D, to: CUT, tz: 'Asia/Tbilisi', late: false, traders: [t(1, '<b>alpha</b>', 1.5), ...[2, 3, 4, 5, 6, 7, 8].map((r) => t(r, `t${r}`, 1 - r / 10)), t(9, 'nine', null)] };
  const text = weeklyText(snap);
  assert.match(text, /Weekly report 2026-W51/);
  assert.match(text, /&lt;b&gt;alpha&lt;\/b&gt;/);
  assert.doesNotMatch(text, /<b>alpha/);
  assert.match(text, /▲2/);
  assert.match(text, /simulated \+0\.25 SOL/);
  const top = text.slice(text.indexOf('Top 5'), text.indexOf('Bottom 3'));
  const bottom = text.slice(text.indexOf('Bottom 3'));
  assert.ok(['alpha', 't2', 't3', 't4', 't5'].every((n) => top.includes(n)) && !top.includes('t6'));
  assert.ok(['t7', 't8', 'nine'].every((n) => bottom.includes(n)) && !bottom.includes('t6'));
  assert.match(bottom, /nine.*unavailable/);
  assert.match(text, /incomplete/i);
  assert.match(text, /never change buy sizes/);
  const lateText = weeklyText({ ...snap, late: true, traders: snap.traders.map((x) => ({ ...x, rank: null })) });
  assert.match(lateText, /off at the cut-off/);

  const row = weekRow(snap.traders[8]);
  assert.equal(row.length, WEEK_COLUMNS.length);
  assert.ok(WEEK_COLUMNS.some((c) => /simulated/i.test(c)));
  const cell = Object.fromEntries(WEEK_COLUMNS.map((c, i) => [c, row[i]]));
  assert.equal(cell['Net observed'], 'unavailable');
  assert.equal(cell['Net simulated (practice copies)'], 'no practice copies');
  assert.equal(cell.Complete, 'incomplete');
});

test('TW5: consistency comes from the share of positive complete weeks once 4 exist, halved when one week makes ≥ 60% of the total', async () => {
  const W = 'W1';
  const snaps = (nets, complete = true) => nets.map((n, i) => ({ week: `2026-W${40 + i}`, traders: [{ wallet: W, complete, observed: { netSol: n } }] }));
  assert.equal(weeklyConsistency(snaps([1, 2, 3]), W), null, 'fewer than 4 weeks');
  assert.equal(weeklyConsistency(snaps([1, 2, 3, 4], false), W), null, 'incomplete weeks do not count');
  assert.equal(weeklyConsistency(snaps([0.3, 0.3, 0.3, -0.1]), W), 0.75);
  assert.equal(weeklyConsistency(snaps([1, -0.5, 0.2, 0.3]), W), 0.375);

  const A = randomAddress();
  const clock = { t: CUT + 2 * H };
  const w = world(clock, [{ wallet: A, name: 'alpha', addedAt: CUT - 60 * D }]);
  for (const s of snaps([0.3, 0.3, 0.3, -0.1])) writeSnapshot(w.dir, s.week, { ...s, traders: s.traders.map((x) => ({ ...x, wallet: A })) });
  writeBeats(w.dir, CUT - 20 * D, clock.t);
  roundTrips(w.L, A, CUT - 10 * D, [1.2]);
  const v = await w.ti.refresh();
  assert.equal(v.ranked[0].consistency, 0.75);
});

test('TW6: the dashboard serves the saved weeks read-only at /api/ti/week', async () => {
  const A = randomAddress();
  const clock = { t: CUT + 10 * 60_000 };
  const w = world(clock, [{ wallet: A, name: 'alpha', addedAt: CUT - 60 * D }]);
  writeBeats(w.dir, CUT - 10 * D, clock.t);
  roundTrips(w.L, A, CUT - 5 * D, [1.2]);
  await w.ti.weekly();
  const server = createDashboardServer({ log: quietLog, bot: { trader: {}, ti: w.ti } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const post = (body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/ti/week', headers: { host: `127.0.0.1:${port}`, 'x-alex-bot': '1', 'content-type': 'application/json' } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  try {
    const latest = await post({});
    assert.equal(latest.status, 200);
    assert.deepEqual(latest.json.weeks, ['2026-W51']);
    assert.equal(latest.json.week.week, '2026-W51');
    assert.equal((await post({ key: '2026-W51' })).json.week.traders[0].name, 'alpha');
    assert.equal((await post({ key: '2026-W40' })).json.week, null);
    assert.equal((await post({ key: '../../state' })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
