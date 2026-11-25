// The Overview screen's numbers: profit line, drawdown, best trade, per-coin profit, Watcher counters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashView } from '../src/dashboard.js';
import { CopyTrader } from '../src/trader.js';
import { tmpStore, FakeRpc, FakeJupiter, quietLog, randomAddress } from './helpers.js';

const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1, dailyLossLimitSol: 0 };

test('dashboard numbers: profit line ends at the real total, drawdown, best trade, coins', () => {
  const t = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: DEFAULTS });
  const A = randomAddress();
  const B = randomAddress();
  const base = Date.now() - 3600e3;
  const sells = [
    { mint: A, symbol: 'AAA', pnlSol: 0.05 },
    { mint: B, symbol: 'BBB', pnlSol: -0.08 },
    { mint: A, symbol: 'AAA', pnlSol: 0.02 },
  ];
  sells.forEach((x, i) => t.state.history.push({ t: base + i * 60e3, mode: 'practice', side: 'sell', sol: 0.1, source: randomAddress(), ...x }));
  t.state.history.push({ t: base, mode: 'live', side: 'sell', mint: A, symbol: 'AAA', pnlSol: 9, sol: 9 }); // other mode: ignored
  t.state.stats.practice.realizedSol = 0.49; // older trades fell out of the history
  const C = randomAddress();
  t.state.positions.practice[C] = { mint: C, symbol: 'CCC', decimals: 6, amount: '1', costSol: 0.1, lastValueSol: 0.13, realizedSol: 0, openedAt: Date.now() };
  t.counters.txSeen = 7;
  const d = dashView({ trader: t, startedAt: 123 });
  assert.equal(d.startedAt, 123);
  assert.equal(d.curve.length, 4, 'start point + 3 sells');
  assert.ok(Math.abs(d.curve.at(-1).v - 0.49) < 1e-9, 'line ends at the real total');
  assert.ok(Math.abs(d.curve[0].v - 0.5) < 1e-9);
  assert.ok(Math.abs(d.maxDrawdownSol - -0.08) < 1e-9, 'biggest dip from a high');
  assert.equal(d.best.symbol, 'AAA');
  assert.ok(Math.abs(d.best.pnlSol - 0.05) < 1e-9);
  const coins = Object.fromEntries(d.tokens.map((x) => [x.symbol, x]));
  assert.ok(Math.abs(coins.AAA.pnlSol - 0.07) < 1e-9);
  assert.ok(Math.abs(coins.BBB.pnlSol - -0.08) < 1e-9);
  assert.ok(Math.abs(coins.CCC.pnlSol - 0.03) < 1e-9);
  assert.equal(coins.CCC.open, true);
  assert.equal(d.tokens[0].symbol, 'BBB', 'biggest move first');
  assert.equal(d.seen.txSeen, 7);
  assert.ok(Math.abs(d.openValueSol - 0.13) < 1e-9);
});

test('dashboard numbers: an empty bot is all zeros, never a crash', () => {
  const t = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: DEFAULTS });
  const d = dashView({ trader: t, startedAt: Date.now() });
  assert.equal(d.curve.length, 1);
  assert.equal(d.curve[0].v, 0);
  assert.equal(d.maxDrawdownSol, 0);
  assert.equal(d.best, null);
  assert.deepEqual(d.tokens, []);
});

test('the Watcher counts what it reads, per wallet', async () => {
  const t = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: DEFAULTS });
  const W = randomAddress();
  await t.addWallet(W, 'w');
  await t.processTx({ meta: null, transaction: { message: { accountKeys: [] } } }, 'sig1', [W], Date.now());
  assert.equal(t.counters.txSeen, 1);
  assert.ok(t.walletActivity[W] > 0);
});
