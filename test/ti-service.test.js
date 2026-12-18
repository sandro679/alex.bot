// Trader Intelligence, phase A: the service (records copied traders' swaps and the bot's practice
// copies into data/ti, refreshes the leaderboard, serves it to the dashboard) and its safety rules:
// it can't trade, change buy sizes or copied wallets, and it never breaks a copy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { TraderIntel } from '../src/ti/service.js';
import { Ledger } from '../src/ti/ledger.js';
import { CopyTrader } from '../src/trader.js';
import { createDashboardServer } from '../src/dashboard.js';
import { ROOT } from '../src/config.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { tmpStore, tmpDir, FakeRpc, FakeJupiter, quietLog, randomAddress, makeTx, tb } from './helpers.js';

const SOL = 1e9;
const RENT = 2039280;
const H = 3_600_000;
const D = 24 * H;
const DEFAULTS = { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, safetyChecks: 1, dailyLossLimitSol: 0 };
const buyTx = (w, mint, payer = w) => makeTx({ keys: [payer, w, randomAddress()], pre: [10 * SOL, 10 * SOL, 0], post: payer === w ? [9 * SOL - 5000 - RENT, 10 * SOL, RENT] : [10 * SOL - 5000, 9 * SOL - RENT, RENT], postTok: [tb(2, mint, w, 1_000_000)] });
const sellTx = (w, mint, back = 1.5) => makeTx({ keys: [w, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [(10 + back) * SOL - 5000, 50 * SOL, RENT], preTok: [tb(2, mint, w, 1_000_000)], postTok: [] });

/** Beats every 2 minutes, written in one go per month file (the ledger's own format). */
function writeBeats(dir, from, to) {
  const byFile = new Map();
  for (let t = from; t <= to; t += 2 * 60_000) {
    const f = path.join(dir, `ledger-${new Date(t).toISOString().slice(0, 7)}.jsonl`);
    byFile.set(f, (byFile.get(f) ?? '') + `${JSON.stringify({ k: 'beat', t })}\n`);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of byFile) fs.appendFileSync(f, text);
}

function setup({ now = () => Date.now() } = {}) {
  const store = tmpStore();
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const trader = new CopyTrader({ store, rpc, jupiter, log: quietLog, defaults: DEFAULTS, now });
  const dir = path.join(tmpDir(), 'ti');
  const quotes = [];
  const ti = new TraderIntel({
    dir,
    now,
    log: quietLog,
    getTraders: () => Object.entries(trader.state.wallets).map(([wallet, w]) => ({ wallet, name: w.name, addedAt: w.addedAt })),
    getBotPositions: (wallet) => trader.positionsList('practice').filter((p) => p.source === wallet).map((p) => ({ mint: p.mint, costSol: p.costSol, valueSol: p.lastValueSol ?? null })),
    quote: async (mint, amount) => {
      quotes.push([mint, amount]);
      return Number(amount) / 1e6; // 1 raw token unit = 1e-6 SOL
    },
    isWatching: () => true,
  });
  trader.on('traderSwap', (e) => ti.recordSwap(e));
  trader.on('trade', (e) => ti.recordBot(e));
  return { store, trader, jupiter, ti, dir, quotes };
}

test('TS1: a copied trader\'s swap and the bot\'s practice copy are recorded in data/ti (fee only when the trader paid it)', async () => {
  const s = setup();
  const W = randomAddress();
  const M = randomAddress();
  await s.trader.addWallet(W, 'w1');
  await s.trader.processTx(buyTx(W, M), 'sigbuy', [W], Date.now());
  assert.ok(s.trader.book('practice')[M], 'the practice copy happened as before');
  await new Promise((r) => setImmediate(r)); // rows are written once the copy path yields (TS8)
  const { rows } = new Ledger(s.dir).read();
  const swap = rows.find((r) => r.k === 'swap');
  assert.equal(swap.w, W);
  assert.equal(swap.sig, 'sigbuy');
  assert.equal(swap.side, 'buy');
  assert.equal(swap.amt, '1000000');
  assert.equal(swap.fee, 0.000005);
  const bot = rows.find((r) => r.k === 'bot');
  assert.equal(bot.w, W);
  assert.equal(bot.side, 'buy');
  assert.ok(bot.sol > 0);
  // relayed (someone else paid): no fee for the trader
  const M2 = randomAddress();
  await s.trader.processTx(buyTx(W, M2, randomAddress()), 'sigrelay', [W], Date.now());
  await new Promise((r) => setImmediate(r));
  assert.equal(new Ledger(s.dir).read().rows.find((r) => r.sig === 'sigrelay').fee, 0);
});

test('TS2: a Trader Intelligence failure never breaks a copy', async () => {
  const s = setup();
  s.ti.recordSwap = () => {
    throw new Error('disk on fire');
  };
  s.ti.recordBot = () => {
    throw new Error('disk on fire');
  };
  const W = randomAddress();
  const M = randomAddress();
  await s.trader.addWallet(W, 'w1');
  await s.trader.processTx(buyTx(W, M), 'b', [W], Date.now());
  assert.ok(s.trader.book('practice')[M], 'still copied');
});

test('TS3: refresh ranks the copied traders from the ledger, values held coins with sell quotes (cached), and writes one rank record a day', async () => {
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const s = setup({ now: () => clock });
  const W = randomAddress();
  await s.trader.addWallet(W, 'alpha');
  s.trader.state.wallets[W].addedAt = clock - 30 * D; // copied since long ago: watching began with the first beat
  const L = new Ledger(s.dir);
  writeBeats(s.dir, clock - 20 * D, clock);
  for (let i = 0; i < 6; i++) {
    const t = clock - (15 - i) * D;
    L.append({ k: 'swap', t, w: W, sig: `b${i}`, side: 'buy', mint: `M${i}`, amt: '1000', sol: 1, fee: 0.00001, tip: 0 });
    L.append({ k: 'swap', t: t + H, w: W, sig: `s${i}`, side: 'sell', mint: `M${i}`, amt: '1000', sol: i % 2 ? 0.8 : 1.6, fee: 0.00001, tip: 0 });
  }
  L.append({ k: 'swap', t: clock - D, w: W, sig: 'open', side: 'buy', mint: 'HELD', amt: '500000', sol: 0.4, fee: 0, tip: 0 });
  const started = performance.now();
  const v = await s.ti.refresh();
  assert.ok(performance.now() - started < 2000, `refresh with 14,400 beats took ${Math.round(performance.now() - started)} ms`);
  assert.equal(v.ranked.length, 1);
  const r = v.ranked[0];
  assert.equal(r.name, 'alpha');
  assert.equal(r.rank, 1);
  assert.equal(r.observed.finished, 6);
  assert.equal(r.observed.openPositions, 1);
  assert.ok(Math.abs(r.observed.unrealizedSol - (0.5 - 0.4)) < 1e-9, 'held coin valued by its quote');
  assert.equal(r.provisional, false, '15 days tracked, 6 finished trades');
  assert.ok(r.coverage > 0.99);
  assert.deepEqual(s.quotes, [['HELD', 500000n]]);
  await s.ti.refresh({ force: true });
  assert.equal(s.quotes.length, 1, 'the quote is reused for 10 minutes');
  const ranksFile = path.join(s.dir, 'ranks.jsonl');
  assert.equal(fs.readFileSync(ranksFile, 'utf8').trim().split('\n').length, 1, 'one record per day');
  // a week later: the rank change is measured against last week's record
  clock += 7 * D;
  const later = await s.ti.refresh({ force: true });
  assert.equal(later.ranked[0].rankChange, 0);
  assert.equal(fs.readFileSync(ranksFile, 'utf8').trim().split('\n').length, 2);
});

test('TS4: beats are written only while the bot is watching', () => {
  const s = setup();
  let watching = false;
  s.ti.isWatching = () => watching;
  s.ti.beat();
  watching = true;
  s.ti.beat();
  assert.equal(new Ledger(s.dir).read().rows.filter((r) => r.k === 'beat').length, 1);
});

test('TS5: rankings never change trading: state, buy sizes and smart size are the same before and after; src/ti imports no trading module', async () => {
  const s = setup();
  const W = randomAddress();
  await s.trader.addWallet(W, 'w1');
  s.trader.state.overrides.smartSize = 1;
  const L = new Ledger(s.dir);
  for (let i = 0; i < 8; i++) {
    L.append({ k: 'swap', t: Date.now() - (i + 2) * H, w: W, side: 'buy', mint: `M${i}`, amt: '10', sol: 1, fee: 0, tip: 0 });
    L.append({ k: 'swap', t: Date.now() - (i + 1) * H, w: W, side: 'sell', mint: `M${i}`, amt: '10', sol: 5, fee: 0, tip: 0 });
  }
  // addWallet's save runs 150 ms later; write it now, or under load it lands during refresh and
  // adds saveSeq to the snapshot (the store's own counter, not a change made by the rankings).
  s.store.saveNow();
  const before = JSON.stringify(s.store.data);
  const size = s.trader.buySizeFor('practice', W);
  const v = await s.ti.refresh({ force: true });
  assert.equal(v.ranked[0].wallet, W, 'ranked first, with a big profit');
  assert.equal(JSON.stringify(s.store.data), before, 'state.json content unchanged');
  assert.deepEqual(s.trader.buySizeFor('practice', W), size);
  assert.equal(s.trader.smartFactor('practice', W), 1, 'smart size reads only the bot\'s own scorecard');
  assert.equal(s.trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
  // import graph: src/ti uses only its own files, the accounting module, the parser and Node built-ins
  const dir = path.join(ROOT, 'src', 'ti');
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const [, spec] of src.matchAll(/(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/g)) {
      assert.ok(/^node:/.test(spec) || /^\.\/[\w-]+\.js$/.test(spec) || ['../accounting.js', '../parse.js'].includes(spec), `${f} imports ${spec}`);
    }
    assert.doesNotMatch(src, /import\(/, `${f}: no dynamic imports`);
  }
  for (const f of ['trader.js', 'config.js', 'policy.js', 'wallet.js', 'jupiter.js', 'wallet-identity.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'src', f), 'utf8'), /from '\.\/ti\//, `${f} never reads Trader Intelligence`);
  }
});

test('TS6: the dashboard serves the leaderboard (read-only) at /api/ti/leaderboard', async () => {
  const s = setup();
  const server = createDashboardServer({ log: quietLog, bot: { trader: s.trader, ti: s.ti } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const body = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/ti/leaderboard', headers: { host: `127.0.0.1:${port}`, 'x-alex-bot': '1', 'content-type': 'application/json' } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(body.status, 200);
    assert.deepEqual(body.json.ranked, []);
    assert.match(body.json.note, /never change buy sizes, copied wallets or the mode/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('TS7: the leaderboard row says "unavailable" (never 0), labels the simulated column and shows provisional and caps', async () => {
  const { leaderRow, LEADER_COLUMNS, rankMove } = await import('../src/ui/ti-view.js');
  assert.ok(LEADER_COLUMNS.some((c) => /simulated/i.test(c)) && LEADER_COLUMNS.some((c) => /observed/i.test(c)));
  const row = leaderRow({ rank: 3, rankChange: -2, name: 'alpha', score: 41.5, provisional: true, flags: ['unpriced'], coverage: 0.9, parts: { copyability: 0.62 }, observed: { netSol: 1.23456, netComplete: false, roi: 0.123, winRate: 0.5, finished: 4, costDragPct: 1.25 }, simulated: { netSol: null }, risk: { maxDrawdownPct: null } });
  assert.equal(row.length, LEADER_COLUMNS.length);
  const by = Object.fromEntries(LEADER_COLUMNS.map((c, i) => [c, row[i]]));
  assert.equal(by.Change, '▼2');
  assert.equal(by['Net observed'], '+1.2346 SOL (incomplete)');
  assert.equal(by['Net simulated (practice copies)'], 'no practice copies');
  assert.equal(by['Max drawdown'], 'unavailable');
  assert.equal(by.ROI, '+12.3%');
  assert.equal(by.Status, 'provisional, unpriced');
  assert.equal(rankMove(null), 'new');
  assert.equal(rankMove(0), '=');
});

test('TS8: recording does no disk work in the copy path: the ledger write waits until the copy path yields', async () => {
  const s = setup();
  const W = randomAddress();
  const M = randomAddress();
  s.ti.recordSwap({ owner: W, signature: 'sigx', tx: buyTx(W, M), events: [{ side: 'buy', mint: M, amount: 1000n, sizeSol: 1 }], tradeAt: Date.now(), receivedAt: Date.now() });
  s.ti.recordBot({ mode: 'practice', source: W, side: 'buy', mint: M, sol: 0.1, gapPct: 1, lagSec: 2, t: Date.now() });
  assert.equal(fs.existsSync(s.dir), false, 'nothing written while the copy is running');
  await new Promise((r) => setImmediate(r));
  const { rows } = new Ledger(s.dir).read();
  assert.deepEqual(rows.map((r) => r.k), ['swap', 'bot'], 'written in order once the copy path yields');
});
