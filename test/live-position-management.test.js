// R1.2 (L1): after a restart the bot is in practice, but live positions that were already open keep
// every exit: copied sales (full and partial), stop-loss, take-profit, the ladder (once), the trailing
// stop, the missed-sell check and manual sales. The bot never leaves practice in these tests: the live
// positions are prepared data, the bot wallet has only an address, and the trader's liveSwap is a
// recording stand-in (nothing is signed or sent). Each sale uses the position's own mode.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog, addressOnlyWallet, liveStandIn } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, ladderPct: 0, safetyChecks: 0 };
const UNITS = 1_000_000n;

const sellTx = (trader, mint, pre, post) =>
  makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, pre)], postTok: post ? [tb(2, mint, trader, post)] : [] });

/** A bot in practice with prepared open positions (as loaded after a restart from live). */
async function restartedBot({ defaults = {}, live = 1, practiceToo = false } = {}) {
  const store = tmpStore();
  const rpc = new FakeRpc();
  const kp = addressOnlyWallet();
  const A = randomAddress();
  const mints = Array.from({ length: live }, () => randomAddress());
  const jupiter = new FakeJupiter(Object.fromEntries(mints.map((m) => [m, 100]))); // 100 lamports a unit: 0.1 SOL each
  const alerts = [];
  const trader = new CopyTrader({ store, rpc, jupiter, keypair: kp, notify: async (t) => alerts.push(t), log: quietLog, defaults: { ...DEFAULTS, ...defaults } });
  trader.sellRetryMs = 1;
  await trader.addWallet(A, 'alex');
  for (const m of mints) {
    const p = { mint: m, symbol: 'LIVE', decimals: 6, amount: String(UNITS), costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: A, openedAt: Date.now() - 10 * 60_000, buyTx: 'prepared', boughtSol: 0.1 };
    trader.book('live')[m] = structuredClone(p);
    if (practiceToo) trader.book('practice')[m] = { ...structuredClone(p), buyTx: null };
    rpc.tokenBalances.set(`${kp.address}:${m}`, UNITS); // the bot wallet holds them
    rpc.tokenBalances.set(`${A}:${m}`, UNITS); // the trader still holds them
  }
  assert.equal(trader.state.mode, 'practice');
  // Recording stand-in for this trader's liveSwap; a sale also lowers the fake wallet balance.
  const swaps = liveStandIn(trader, { quote: (i, _o, a) => BigInt(Math.floor(Number(a) * jupiter.rate(i))) });
  const recorded = trader.liveSwap;
  trader.liveSwap = async (i, o, a, opts) => {
    const r = await recorded(i, o, a, opts);
    const key = `${kp.address}:${i}`;
    rpc.tokenBalances.set(key, (rpc.tokenBalances.get(key) ?? 0n) - BigInt(a));
    return r;
  };
  return { store, rpc, jupiter, trader, kp, A, mints, swaps, alerts };
}

const sells = (swaps, mint) => swaps.filter((c) => c.side === 'sell' && (!mint || c.inputMint === mint));
const lastSale = (t, mint, mode = 'live') => [...t.state.history].reverse().find((h) => h.mint === mint && h.side === 'sell' && h.mode === mode);

test('copied full sale: the live position is sold with real money (stand-in), the practice one on paper', async () => {
  const { trader, A, mints, swaps, jupiter } = await restartedBot({ practiceToo: true });
  const [M] = mints;
  await trader.processTx(sellTx(A, M, 1000, 0), 's', [A], Date.now());
  assert.equal(sells(swaps, M).length, 1);
  assert.equal(sells(swaps, M)[0].amount, UNITS, 'all the wallet holds');
  assert.equal(trader.book('live')[M], undefined);
  assert.equal(trader.book('practice')[M], undefined);
  assert.match(lastSale(trader, M, 'live').reason, /sold everything/);
  assert.ok(lastSale(trader, M, 'practice'));
  assert.ok(jupiter.orders.every((o) => !o.taker), 'nothing ever fetched a real (signable) order');
  assert.equal(trader.state.mode, 'practice');
});

test('copied partial sales: 50%, then 30% of the rest, then the rest; amounts exact', async () => {
  const { trader, A, mints, swaps } = await restartedBot();
  const [M] = mints;
  await trader.processTx(sellTx(A, M, 1000, 500), 's1', [A], Date.now());
  assert.equal(sells(swaps, M)[0].amount, 500_000n);
  assert.equal(trader.book('live')[M].amount, '500000');
  await trader.processTx(sellTx(A, M, 500, 350), 's2', [A], Date.now());
  assert.equal(sells(swaps, M)[1].amount, 150_000n);
  assert.equal(trader.book('live')[M].amount, '350000');
  await trader.processTx(sellTx(A, M, 350, 0), 's3', [A], Date.now());
  assert.equal(sells(swaps, M)[2].amount, 350_000n);
  assert.equal(trader.book('live')[M], undefined);
  assert.equal(sells(swaps).length, 3);
});

test('stop-loss, take-profit, trailing stop: one live sale each, for the right reason', async () => {
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { stopLossPct: 40 } });
    jupiter.prices[mints[0]] = 50; // −50%
    await trader.checkExits();
    assert.equal(sells(swaps).length, 1);
    assert.match(lastSale(trader, mints[0]).reason, /stop-loss/);
  }
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { takeProfitPct: 50 } });
    jupiter.prices[mints[0]] = 200; // +100%
    await trader.checkExits();
    assert.equal(sells(swaps).length, 1);
    assert.match(lastSale(trader, mints[0]).reason, /take-profit/);
  }
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { trailingStopPct: 30 } });
    jupiter.prices[mints[0]] = 200; // up to +100%: the peak is recorded, nothing sold
    await trader.checkExits();
    assert.equal(sells(swaps).length, 0);
    jupiter.prices[mints[0]] = 130; // −35% from the peak
    await trader.checkExits();
    assert.equal(sells(swaps).length, 1);
    assert.match(lastSale(trader, mints[0]).reason, /trailing/i);
  }
});

test('the ladder sells half once, never twice', async () => {
  const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { ladderPct: 100 } });
  const [M] = mints;
  jupiter.prices[M] = 250; // +150%
  await trader.checkExits();
  assert.equal(sells(swaps, M).length, 1);
  assert.equal(sells(swaps, M)[0].amount, UNITS / 2n);
  assert.equal(trader.book('live')[M].ladderDone, true);
  await trader.checkExits();
  await trader.checkExits();
  assert.equal(sells(swaps, M).length, 1, 'the ladder runs once');
});

test('the missed-sell check sells a live position the trader no longer holds', async () => {
  const { trader, rpc, A, mints, swaps } = await restartedBot();
  rpc.tokenBalances.set(`${A}:${mints[0]}`, 0n);
  await trader.reconcile();
  assert.equal(sells(swaps).length, 1);
  assert.match(lastSale(trader, mints[0]).reason, /no longer holds/);
});

test('with every price exit off, copied sales and the missed-sell check still run', async () => {
  const { trader, rpc, A, mints, swaps, jupiter } = await restartedBot({ live: 2 });
  jupiter.prices[mints[0]] = 1; // −99%: nothing happens, all price exits are off
  await trader.checkExits();
  assert.equal(sells(swaps).length, 0);
  await trader.processTx(sellTx(A, mints[0], 1000, 0), 's', [A], Date.now());
  rpc.tokenBalances.set(`${A}:${mints[1]}`, 0n);
  await trader.reconcile();
  assert.equal(sells(swaps).length, 2);
});

test('a manual sale of a live position uses that position (live), with the stand-in', async () => {
  const { trader, mints, swaps } = await restartedBot();
  await trader.sellPosition('live', mints[0], 1, 'sold from Telegram (/sell)');
  assert.equal(sells(swaps).length, 1);
  assert.equal(sells(swaps)[0].inputMint, mints[0]);
  assert.equal(trader.book('live')[mints[0]], undefined);
});

test('new buys after the restart are practice: 30 copied buys, 0 live requests, 0 new live positions', async () => {
  const { trader, A, swaps, jupiter } = await restartedBot({ defaults: { maxOpenPositions: 50, dailyLimitSol: 100 } });
  const liveBefore = Object.keys(trader.book('live')).sort();
  for (let i = 0; i < 30; i++) {
    const m = randomAddress();
    jupiter.prices[m] = 100;
    const tx = makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, m, A, 1_000_000)] });
    await trader.processTx(tx, `b${i}`, [A], Date.now());
  }
  assert.equal(swaps.length, 0, 'no live request of any kind');
  assert.equal(jupiter.orders.filter((o) => o.taker).length, 0, 'no real (signable) order');
  assert.deepEqual(Object.keys(trader.book('live')).sort(), liveBefore, 'no new live positions');
  assert.equal(Object.keys(trader.book('practice')).length, 30);
});
