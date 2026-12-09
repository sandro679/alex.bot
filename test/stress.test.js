// Many trades at the same moment, with slow and jittery network answers: the limits must hold,
// nothing is bought twice, and every buy/sell pair ends consistent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { detectSwaps } from '../src/parse.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog, addressOnlyWallet, liveStandIn } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const buyTx = (trader, mint, sol = 1, amount = 1_000_000) =>
  makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - sol * SOL - 5000 - RENT, 50 * SOL + sol * SOL, RENT], postTok: [tb(2, mint, trader, amount)] });
const sellTx = (trader, mint, pre, post) =>
  makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, pre)], postTok: post ? [tb(2, mint, trader, post)] : [] });

function setup({ defaults = {}, keypair = null } = {}) {
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => {
    await sleep(Math.random() * 15);
    return { isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 };
  };
  const jupiter = new FakeJupiter();
  // Every Jupiter answer takes 0–25 ms, in random order.
  const order = jupiter.order.bind(jupiter);
  jupiter.order = async (args) => {
    await sleep(Math.random() * 25);
    return order(args);
  };
  const alerts = [];
  const trader = new CopyTrader({
    store: tmpStore(),
    rpc,
    jupiter,
    keypair,
    notify: async (t) => alerts.push(t),
    log: quietLog,
    defaults: { buySol: 0.1, dailyLimitSol: 0.5, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1, ...defaults },
  });
  return { trader, jupiter, rpc, alerts };
}

test('stress: 40 different buys at once never break max positions or the daily limit', async () => {
  const { trader, jupiter } = setup({ defaults: { dailyLimitSol: 10 } });
  const A = randomAddress();
  await trader.addWallet(A, 'busy');
  const mints = Array.from({ length: 40 }, () => randomAddress());
  for (const m of mints) jupiter.prices[m] = 1000;
  await Promise.all(mints.map((m, i) => trader.processTx(buyTx(A, m), `s${i}`, [A], Date.now())));
  assert.equal(Object.keys(trader.book()).length, 5, 'max 5 open positions');
  assert.equal(trader.state.stats.practice.buys, 5);
  assert.equal(trader.inFlight.size, 0, 'nothing left running');

  // Daily limit: room for 5 positions but only 0.3 SOL a day.
  const t2 = setup({ defaults: { dailyLimitSol: 0.3, maxOpenPositions: 50 } });
  await t2.trader.addWallet(A, 'busy');
  const more = Array.from({ length: 30 }, () => randomAddress());
  for (const m of more) t2.jupiter.prices[m] = 1000;
  await Promise.all(more.map((m, i) => t2.trader.processTx(buyTx(A, m), `d${i}`, [A], Date.now())));
  assert.equal(t2.trader.state.stats.practice.buys, 3);
  assert.ok(t2.trader.daily().spent.practice <= 0.3 + 1e-9);
});

test('stress: the same trade reported 25 times at once is bought once', async () => {
  const { trader, rpc } = setup();
  const A = randomAddress();
  const M = randomAddress();
  await trader.addWallet(A, 'a');
  rpc.txs.set('dup', buyTx(A, M));
  await Promise.all(Array.from({ length: 25 }, () => trader.onSignature('dup', A)));
  assert.equal(trader.state.stats.practice.buys, 1);
});

test('stress: 20 coins bought and sold at almost the same moment end up consistent', async () => {
  const { trader, jupiter } = setup({ defaults: { maxOpenPositions: 50, dailyLimitSol: 100 } });
  const A = randomAddress();
  await trader.addWallet(A, 'flipper');
  const mints = Array.from({ length: 20 }, () => randomAddress());
  for (const m of mints) jupiter.prices[m] = 1000;
  // Each sell arrives a few ms after its buy, while the buy may still be running.
  await Promise.all(
    mints.map(async (m, i) => {
      const buy = trader.processTx(buyTx(A, m), `b${i}`, [A], Date.now());
      await sleep(Math.random() * 10);
      const sell = trader.processTx(sellTx(A, m, 1_000_000, 0), `x${i}`, [A], Date.now());
      await Promise.all([buy, sell]);
    }),
  );
  const st = trader.state.stats.practice;
  assert.equal(st.buys, 20);
  assert.equal(st.sells, 20, 'every sell waited for its buy');
  assert.equal(Object.keys(trader.book()).length, 0);
  assert.equal(st.wins + st.losses, 20);
  assert.equal(trader.inFlight.size, 0);
});

// R1.3 requirement change (approved): live buys are refused at the top of doBuy. This used to check one
// live buy request per position under concurrency; now 15 simultaneous live buys must all be refused
// with nothing ordered, nothing called and nothing left in flight. Concurrency of real buys stays
// covered by the practice stress tests above; live buy execution is tested in R4.
test('stress (live path, R1.3 live lock): 15 live buys at once are all refused: 0 orders, 0 stand-in calls, 0 positions, nothing left in flight', async () => {
  const kp = addressOnlyWallet();
  const { trader, jupiter } = setup({ keypair: kp, defaults: { maxOpenPositions: 6, dailyLimitSol: 100 } });
  const calls = liveStandIn(trader, { quote: (_i, _o, amount) => amount / 1000n });
  const recorded = trader.liveSwap;
  trader.liveSwap = async (...a) => (await sleep(Math.random() * 25), recorded(...a));
  const A = randomAddress();
  await trader.addWallet(A, 'a');
  await trader.refreshBalance();
  const spentBefore = trader.daily().spent.live;
  const mints = Array.from({ length: 15 }, () => randomAddress());
  for (const m of mints) jupiter.prices[m] = 1000;
  await Promise.all(
    mints.map(async (m, i) => {
      const tx = buyTx(A, m);
      for (const ev of detectSwaps(tx, A)) await trader.copyBuyAs('live', A, ev, `l${i}`, Date.now());
    }),
  );
  assert.equal(trader.state.mode, 'practice', 'the bot never left practice');
  assert.equal(Object.keys(trader.book('live')).length, 0);
  assert.equal(calls.length, 0, 'no live buy request');
  assert.equal(jupiter.orders.length, 0, 'no order of any kind');
  assert.equal(trader.daily().spent.live, spentBefore);
  assert.equal(trader.inFlight.size, 0);
});

test('stress: with all positions full, 30 more buys give one "positions full" message, not 30', async () => {
  const alerts = [];
  const { trader, jupiter } = setup({ defaults: { maxOpenPositions: 2, dailyLimitSol: 100 } });
  trader.notify = async (t) => alerts.push(t);
  const A = randomAddress();
  await trader.addWallet(A, 'busy');
  const mints = Array.from({ length: 32 }, () => randomAddress());
  for (const m of mints) jupiter.prices[m] = 1000;
  for (const [i, m] of mints.entries()) await trader.processTx(buyTx(A, m), `f${i}`, [A], Date.now());
  assert.equal(Object.keys(trader.book()).length, 2);
  assert.equal(alerts.filter((a) => /open positions \(your max\)/.test(a)).length, 1);
});

test('a busy Jupiter (429) during a copy gets one quick retry instead of a missed copy', async () => {
  const { trader, jupiter } = setup({ defaults: { safetyChecks: 0 } });
  const A = randomAddress();
  const M = randomAddress();
  await trader.addWallet(A, 'a');
  jupiter.prices[M] = 1000;
  const order = jupiter.order.bind(jupiter);
  let calls = 0;
  jupiter.order = async (args) => {
    if (++calls === 1) throw Object.assign(new Error('Jupiter: Too many requests'), { status: 429, retryable: true });
    return order(args);
  };
  await trader.processTx(buyTx(A, M), 'x', [A], Date.now());
  assert.ok(trader.book()[M], 'copied after the retry');
  assert.equal(calls, 2);

  // A real "no route" error is not retried.
  const N = randomAddress();
  calls = 0;
  jupiter.order = async () => {
    calls++;
    throw Object.assign(new Error('Jupiter: Could not find any route'), { status: 400, retryable: false });
  };
  await trader.processTx(buyTx(A, N), 'y', [A], Date.now());
  assert.equal(calls, 1);
});
