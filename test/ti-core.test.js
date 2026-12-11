// Trader Intelligence, phase A: the ledger (data/ti only), coverage, the metrics (observed and
// simulated kept apart, net after costs, risk) and the 20-trader leaderboard with its caps.
// Practice only: nothing here can trade, change a buy size or a copied wallet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Ledger, coverage } from '../src/ti/ledger.js';
import { dayKey, weekKey, weekStart } from '../src/ti/time.js';
import { traderMetrics, openHoldings } from '../src/ti/metrics.js';
import { leaderboard, WEIGHTS } from '../src/ti/rank.js';
import { coinBooks } from '../src/accounting.js';
import { tmpDir, randomAddress } from './helpers.js';

const H = 3_600_000;
const D = 24 * H;
const TZ = 'Asia/Tbilisi';
const close = (x, y, msg) => assert.ok(Math.abs(x - y) < 1e-9, `${msg ?? ''} ${x} != ${y}`);

test('T1: Tbilisi days and weeks: the week starts Monday 00:00 Tbilisi (Sunday 20:00 UTC)', () => {
  const sunLate = Date.parse('2026-12-20T19:59:59Z'); // Sunday 23:59:59 Tbilisi
  const monStart = Date.parse('2026-12-20T20:00:00Z'); // Monday 00:00 Tbilisi
  assert.equal(dayKey(sunLate, TZ), '2026-12-20');
  assert.equal(dayKey(monStart, TZ), '2026-12-21');
  assert.equal(weekKey(sunLate, TZ), '2026-W51');
  assert.equal(weekKey(monStart, TZ), '2026-W52');
  assert.equal(weekStart(monStart + 3 * D + 5 * H, TZ), monStart);
  assert.equal(weekStart(sunLate, TZ), monStart - 7 * D);
  assert.equal(weekKey(Date.parse('2027-01-03T12:00:00Z'), TZ), '2026-W53', 'ISO week of the Thursday');
});

test('T2: the ledger appends to monthly files under its own folder and reads back in time order; a bad line is skipped and counted', () => {
  const dir = path.join(tmpDir(), 'ti');
  const L = new Ledger(dir);
  const t0 = Date.parse('2026-11-30T23:00:00Z');
  assert.equal(L.append({ k: 'beat', t: t0 + 2 * H }), true);
  L.append({ k: 'swap', t: t0, w: 'W1', side: 'buy', mint: 'M', amt: 10n, sol: 1, fee: 0.000005, tip: 0 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ledger-2026-11.jsonl', 'ledger-2026-12.jsonl']);
  fs.appendFileSync(path.join(dir, 'ledger-2026-12.jsonl'), '{not json\n');
  const { rows, bad } = L.read();
  assert.equal(bad, 1);
  assert.deepEqual(rows.map((r) => r.k), ['swap', 'beat']);
  assert.equal(rows[0].amt, '10', 'amounts are stored as text');
  assert.equal(L.read(t0 + H).rows.length, 1, 'from a time');
});

test('T3: pruning keeps 90 days: only whole months that ended more than 90 days ago are deleted', () => {
  const dir = path.join(tmpDir(), 'ti');
  const now = Date.parse('2026-12-11T12:00:00Z');
  const L = new Ledger(dir, { now: () => now });
  for (const m of ['2026-07-15', '2026-08-31', '2026-09-01', '2026-12-01']) L.append({ k: 'beat', t: Date.parse(`${m}T10:00:00Z`) });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not ours');
  assert.deepEqual(L.prune().sort(), ['ledger-2026-07.jsonl', 'ledger-2026-08.jsonl']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ledger-2026-09.jsonl', 'ledger-2026-12.jsonl', 'notes.txt']);
});

test('T4: the ledger refuses to grow past its size cap (rows are dropped, never anything else written)', () => {
  const dir = path.join(tmpDir(), 'ti');
  const L = new Ledger(dir, { maxFileBytes: 200 });
  const t = Date.parse('2026-12-01T00:00:00Z');
  let ok = 0;
  for (let i = 0; i < 20; i++) ok += L.append({ k: 'beat', t: t + i }) ? 1 : 0;
  assert.ok(ok > 0 && ok < 20);
  assert.ok(fs.statSync(path.join(dir, 'ledger-2026-12.jsonl')).size <= 200);
  assert.equal(L.dropped, 20 - ok);
});

test('T5: coverage: beats up to 5 min apart count as watched; longer gaps are listed', () => {
  const t0 = 1_800_000_000_000;
  const beats = [];
  for (let t = t0; t <= t0 + 2 * H; t += 2 * 60_000) beats.push(t);
  for (let t = t0 + 4 * H; t <= t0 + 6 * H; t += 2 * 60_000) beats.push(t);
  const c = coverage(beats, t0, t0 + 6 * H);
  close(c.share, 4 / 6);
  assert.deepEqual(c.gaps, [{ from: t0 + 2 * H, to: t0 + 4 * H }]);
  const tail = coverage(beats, t0, t0 + 7 * H);
  assert.deepEqual(tail.gaps.at(-1), { from: t0 + 6 * H, to: t0 + 7 * H }, 'not watched since the last beat');
  assert.equal(coverage([], t0, t0 + H).share, 0);
});

// A trader's swaps: three finished trades (two wins, one loss) and one coin still held.
const W = randomAddress();
const T0 = Date.parse('2026-11-01T08:00:00Z');
const swap = (t, side, mint, amt, sol, fee = 0.00001, tip = 0) => ({ k: 'swap', t, w: W, side, mint, amt: String(amt), sol, fee, tip });
const rows = [
  swap(T0, 'buy', 'A', 100, 1),
  swap(T0 + 2 * H, 'sell', 'A', 100, 1.8),
  swap(T0 + 1 * D, 'buy', 'B', 100, 1),
  swap(T0 + 1 * D + 10_000, 'sell', 'B', 100, 0.5), // held 10 s: too fast to copy
  swap(T0 + 2 * D, 'buy', 'C', 100, 2, 0.00001, 0.001),
  swap(T0 + 3 * D, 'sell', 'C', 100, 3),
  swap(T0 + 4 * D, 'buy', 'E', 1000, 1),
  { k: 'bot', t: T0 + 60_000, w: W, side: 'buy', mint: 'A', sol: 0.1, gap: 2, lag: 4 },
  { k: 'bot', t: T0 + 2 * H + 30_000, w: W, side: 'sell', mint: 'A', sol: 0.18, pnl: 0.08 },
  { k: 'bot', t: T0 + 1 * D + 60_000, w: W, side: 'buy', mint: 'B', sol: 0.1, gap: 6, lag: 8 },
  { k: 'swap', t: T0, w: 'someone else', side: 'buy', mint: 'Z', amt: '1', sol: 50 },
];

test('T6: observed figures come from the trader\'s own swaps: average cost after fees and tips; realized, unrealized and net apart', () => {
  const to = T0 + 5 * D;
  const held = openHoldings(rows, W, to);
  assert.deepEqual(held.map((h) => [h.mint, h.amount]), [['E', 1000n]]);
  close(held[0].costSol, 1.00001);
  const m = traderMetrics({ wallet: W, rows, from: T0 - D, to, quotes: new Map([['E', 0.7]]), tz: TZ });
  const o = m.observed;
  close(o.realizedSol, (1.8 - 0.00001 - 1.00001) + (0.5 - 0.00001 - 1.00001) + (3 - 0.00001 - 2.00001));
  close(o.unrealizedSol, 0.7 - 1.00001);
  close(o.netSol, o.realizedSol + o.unrealizedSol);
  close(o.feesSol, 0.00007);
  close(o.tipsSol, 0.001);
  close(o.costDragSol, 0.00107, 'fees + tips, counted once');
  close(o.deployedSol, 1.00001 + 1.00001 + 2.00001 + 1.00001);
  close(o.roi, o.netSol / o.deployedSol);
  assert.equal(o.finished, 3);
  assert.equal(o.wins, 2);
  assert.equal(o.losses, 1);
  close(o.winRate, 2 / 3);
  assert.equal(o.best.mint, 'C');
  assert.equal(o.worst.mint, 'B');
  assert.equal(o.pricedShare, 1);
  assert.equal(o.netComplete, true);
});

test('T7: simulated copy = the bot\'s own practice copies of that trader, a separate figure never added to observed', () => {
  const m = traderMetrics({ wallet: W, rows, from: T0 - D, to: T0 + 5 * D, quotes: new Map([['E', 0.7]]), bot: { positions: [{ mint: 'B', costSol: 0.1, valueSol: 0.03 }] }, tz: TZ });
  const s = m.simulated;
  close(s.realizedSol, 0.08);
  close(s.unrealizedSol, -0.07);
  close(s.netSol, 0.01);
  close(s.deployedSol, 0.2);
  assert.equal(s.sales, 1);
  assert.equal(s.entryGapMedianPct, 4);
  assert.equal(s.copyLagMedianSec, 6);
  assert.ok(!('simulated' in m.observed) && !('observed' in m.simulated));
  const unpriced = traderMetrics({ wallet: W, rows, from: T0 - D, to: T0 + 5 * D, bot: { positions: [{ mint: 'B', costSol: 0.1, valueSol: null }] }, tz: TZ });
  assert.equal(unpriced.simulated.unrealizedSol, null, 'a practice coin without a fresh value is unavailable');
  assert.equal(unpriced.observed.unrealizedSol, null, 'no quote for the trader\'s coin: unavailable, not 0');
  assert.equal(unpriced.observed.netComplete, false);
});

test('T8: risk: drawdown on the equity curve, loss streak, wipe-outs, concentration, unpriced share, too-fast-to-copy share', () => {
  const m = traderMetrics({ wallet: W, rows, from: T0 - D, to: T0 + 5 * D, quotes: new Map([['E', 0.7]]), tz: TZ });
  const r = m.risk;
  // equity (realized from the window start, then unrealized at the end): +0.79998, +0.29996, +1.29994, +0.99993
  close(r.maxDrawdownSol, 0.50002);
  close(r.maxDrawdownPct, (0.50002 / m.observed.deployedSol) * 100);
  close(r.currentDrawdownSol, 1.29994 - 0.99993);
  assert.equal(r.lossStreak, 1);
  assert.equal(r.wipeoutShare, 0);
  close(r.concentrationTop1, 1, 'one coin open');
  close(r.unpricedShare, 0);
  close(r.tooFastShare, 1 / 3, 'B was held 10 s, under 2 × the 6 s copy lag');
  assert.equal(r.provisional, true, 'under 14 days or 5 finished trades');
  assert.ok(Number.isFinite(r.worstDaySol));
});

const fakeTrader = (wallet, over = {}) => ({
  wallet,
  name: wallet.slice(0, 4),
  trackedDays: 30,
  coverage: 1,
  observed: { netSol: 1, grossNetSol: 1.1, roi: 0.1, finished: 10, wins: 6, losses: 4, winRate: 0.6, pricedShare: 1, costDragPct: 1, netComplete: true, ...over.observed },
  simulated: { netSol: 0.1, roi: 0.05, sales: 5, ...over.simulated },
  risk: { maxDrawdownPct: 10, downsideRatio: 1, tooFastShare: 0.1, positiveDayShare: 0.6, ...over.risk },
  ...over.top,
});

test('T9: the leaderboard: weights 30/25/15/20/10 from NET figures; a big gross with a negative net never ranks first', () => {
  assert.deepEqual(WEIGHTS, { return: 30, risk: 25, consistency: 15, copyability: 20, cost: 10 });
  const good = fakeTrader('GOOD1111');
  const grossy = fakeTrader('GROSS111', { observed: { netSol: -0.5, grossNetSol: 50, roi: -0.05, costDragPct: 40 } });
  const mid = fakeTrader('MID11111', { observed: { roi: 0.02 } });
  const lb = leaderboard([grossy, mid, good]);
  assert.deepEqual(lb.ranked.map((x) => x.wallet), ['GOOD1111', 'MID11111', 'GROSS111']);
  assert.ok(lb.ranked.every((x) => x.score >= 0 && x.score <= 100));
  assert.equal(lb.ranked[0].rank, 1);
});

test('T10: caps: provisional below the rest; unpriced < 80% → ≤ 50; not profitable to copy → ≤ 40; low coverage → ≤ 50', () => {
  const best = fakeTrader('BEST1111', { observed: { roi: 10 } });
  const few = fakeTrader('FEW11111', { observed: { roi: 9, finished: 4 } });
  const young = fakeTrader('YOUNG111', { observed: { roi: 9 }, top: { trackedDays: 10 } });
  const unpriced = fakeTrader('UNPR1111', { observed: { roi: 8, pricedShare: 0.7 } });
  const nocopy = fakeTrader('NOCP1111', { observed: { roi: 7 }, simulated: { netSol: -0.01, sales: 3 } });
  const gappy = fakeTrader('GAPY1111', { observed: { roi: 6 }, top: { coverage: 0.7 } });
  const lb = leaderboard([few, young, unpriced, nocopy, gappy, best]);
  const by = Object.fromEntries(lb.ranked.map((x) => [x.wallet, x]));
  assert.ok(by.UNPR1111.score <= 50 && by.UNPR1111.flags.includes('unpriced'));
  assert.ok(by.NOCP1111.score <= 40 && by.NOCP1111.flags.includes('not profitable to copy'));
  assert.ok(by.GAPY1111.score <= 50 && by.GAPY1111.flags.includes('low coverage'));
  assert.equal(by.FEW11111.provisional, true);
  assert.equal(by.YOUNG111.provisional, true);
  const order = lb.ranked.map((x) => x.wallet);
  assert.ok(order.indexOf('FEW11111') > order.indexOf('GAPY1111') && order.indexOf('YOUNG111') > order.indexOf('NOCP1111'), 'provisional never above a non-provisional trader');
  assert.equal(order[0], 'BEST1111');
});

test('T11: ties go to more finished trades, then the lower drawdown; with no simulated sales copyability uses the too-fast share only', () => {
  // Finished trades and drawdown % are not score inputs here (same percentiles), so all three tie.
  const lb = leaderboard([fakeTrader('AAAA1111', { observed: { finished: 10 } }), fakeTrader('BBBB1111', { observed: { finished: 12 } }), fakeTrader('DDDD1111', { observed: { finished: 12 } })]);
  assert.equal(new Set(lb.ranked.map((x) => x.score)).size, 1, 'same inputs, same score');
  assert.equal(lb.ranked.at(-1).wallet, 'AAAA1111', 'fewer finished trades last');
  const dd = leaderboard([fakeTrader('XXXX1111', { risk: { maxDrawdownPct: 10 } }), fakeTrader('YYYY1111', { risk: { maxDrawdownPct: 10 } })]);
  assert.equal(dd.ranked.length, 2);
  // the drawdown tie-break: equal score and finished trades, lower drawdown first
  const sorted = leaderboard([fakeTrader('HIGH1111', { risk: { maxDrawdownPct: 20, downsideRatio: 2 } }), fakeTrader('LOW11111', { risk: { maxDrawdownPct: 5, downsideRatio: 0.5 } })]);
  assert.equal(sorted.ranked[0].score, sorted.ranked[1].score, 'one better, one worse on risk: same risk part');
  assert.equal(sorted.ranked[0].wallet, 'LOW11111');
  const nosim = leaderboard([fakeTrader('NOSM1111', { simulated: { netSol: null, roi: null, sales: 0 } })]);
  assert.ok(Number.isFinite(nosim.ranked[0].parts.copyability));
});

test('T12: no data, no rank: a trader without any trade in the window is listed as not ranked with the reason', () => {
  const lb = leaderboard([fakeTrader('GOOD1111'), fakeTrader('IDLE1111', { observed: { finished: 0, netSol: 0, roi: null } })]);
  assert.deepEqual(lb.ranked.map((x) => x.wallet), ['GOOD1111']);
  assert.deepEqual(lb.notRanked.map((x) => [x.wallet, x.reason]), [['IDLE1111', 'no finished trades in the last 30 days']]);
});

test('T13: books keep each sale with its time (windowed realized results)', () => {
  const { coins } = coinBooks([
    { t: 1, side: 'buy', mint: 'A', amount: 100n, sol: 1 },
    { t: 2, side: 'sell', mint: 'A', amount: 50n, sol: 1 },
    { t: 3, side: 'sell', mint: 'A', amount: 50n, sol: 0.25 },
  ]);
  const a = coins.get('A');
  assert.deepEqual(a.sales.map((s) => s.t), [2, 3]);
  close(a.sales[0].resultSol, 0.5);
  close(a.sales[1].resultSol, -0.25);
  assert.deepEqual(a.buyList.map((b) => [b.t, b.costSol]), [[1, 1]]);
});

test('T14: the ledger reads only what was appended since the last read; a half-written last line waits; a file that shrinks is read again', () => {
  const dir = path.join(tmpDir(), 'ti');
  const L = new Ledger(dir);
  const t0 = Date.parse('2026-12-10T00:00:00Z');
  L.append({ k: 'beat', t: t0 });
  assert.equal(L.read().rows.length, 1);
  const f = path.join(dir, 'ledger-2026-12.jsonl');
  fs.appendFileSync(f, `${JSON.stringify({ k: 'beat', t: t0 + 1 })}\n{"k":"beat","t":`);
  const mid = L.read();
  assert.deepEqual(mid.rows.map((r) => r.t), [t0, t0 + 1]);
  assert.equal(mid.bad, 0, 'a line still being written is not counted as unreadable');
  fs.appendFileSync(f, `${t0 + 2}}\nnot json\n`);
  const after = L.read();
  assert.deepEqual(after.rows.map((r) => r.t), [t0, t0 + 1, t0 + 2]);
  assert.equal(after.bad, 1);
  assert.equal(L.read().bad, 1, 'a bad line is counted once per read, not again per read');
  fs.writeFileSync(f, `${JSON.stringify({ k: 'beat', t: t0 + 9 })}\n`);
  assert.deepEqual(L.read().rows.map((r) => r.t), [t0 + 9], 'replaced by a shorter file: read again from the start');
  fs.rmSync(f);
  assert.deepEqual(L.read().rows, []);
});
