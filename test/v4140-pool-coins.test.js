// v4.14.0 nopool (noPool, on by default): a coin that already left its launch curve and trades in a pool is
// not copied. Through the copy engine in practice mode with fake Jupiter and RPC. Nothing reaches the internet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { RUG_DEFAULTS, isWallet } from '../src/rug-guard.js';
import { SETTINGS, parseSetting, loadConfig } from '../src/config.js';
import { poolBlock } from '../src/entry-rules.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-23T12:00:00Z');
const BAG = 2_000_000_000_000;
const PRICE = (100 / 1e15) * SOL; // lamports per raw unit of a coin worth 100 SOL
const CURVES = { pump: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', bonk: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj' };
const AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const poolAddress = () => {
  for (;;) {
    const a = randomAddress();
    if (!isWallet(a)) return a;
  }
};

/** The trader buys BAG of `mint` from `pool` through `program`; pool null = the trade shows no pool. */
function buyTx(trader, mint, { program, pool = poolAddress() } = {}) {
  const paid = Math.round(PRICE * BAG);
  const other = pool ?? randomAddress();
  const tx = makeTx({ keys: [trader, other, randomAddress(), randomAddress()], pre: [100 * SOL, 80 * SOL, RENT, RENT], post: [100 * SOL - paid - 5000, 80 * SOL + paid, RENT, RENT], preTok: pool ? [tb(3, mint, pool, 500e12)] : [], postTok: [tb(2, mint, trader, BAG), ...(pool ? [tb(3, mint, pool, 500e12 - BAG)] : [])] });
  if (program) tx.meta.innerInstructions = [{ index: 0, instructions: [{ programId: program, accounts: [mint, other, trader] }] }];
  return tx;
}

async function setup(extra = {}) {
  const jupiter = new FakeJupiter();
  const A = randomAddress();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, traderMaxOpen: 0, traderMaxSol: 0, noPool: 1, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async () => {}, log: quietLog, defaults, now: () => T0 });
  await trader.addWallet(A, 'alpha');
  let n = 0;
  const buy = async (opts, end = 'pump') => {
    const mint = randomAddress().slice(0, -4) + end;
    jupiter.prices[mint] = PRICE;
    await trader.processTx(buyTx(A, mint, opts), `b${++n}`, [A], T0);
    return mint;
  };
  return { trader, jupiter, buy };
}

test('PC1 the setting: on by default, .env and /set turn it off', async () => {
  const d = SETTINGS.nopool;
  assert.deepEqual([d.key, d.group, d.min, d.max, d.toggle], ['noPool', 'protect', 0, 1, true]);
  assert.equal(loadConfig({ env: {}, envFile: null }).defaults.noPool, 1);
  assert.equal(loadConfig({ env: { NO_POOL_COINS: '0' }, envFile: null }).defaults.noPool, 0);
  assert.ok(parseSetting('nopool', '2').error);
});

test('PC2 the rule on its own', () => {
  assert.equal(poolBlock({ pool: { curve: true } }, { noPool: 1 }), null);
  assert.match(poolBlock({ pool: { curve: false } }, { noPool: 1 }), /^pool coin: it already left/);
  assert.match(poolBlock({ pool: null }, { noPool: 1 }), /^pool coin: their trade doesn't show/, 'not shown: not copied');
  assert.equal(poolBlock(undefined, { noPool: 1 }), null, 'no transaction at hand');
  for (const s of [{ noPool: 0 }, {}, undefined]) assert.equal(poolBlock({ pool: { curve: false } }, s), null, 'off');
});

test('PC3 coins on the pump.fun or letsbonk curve are copied; pool coins are skipped before any quote, with their own count', async () => {
  const { trader, jupiter, buy } = await setup();
  for (const end of ['pump', 'bonk']) assert.ok(trader.book()[await buy({ program: CURVES[end] }, end)], `${end} on its curve: copied`);
  const quotes = jupiter.orders.length;
  for (const opts of [{ program: AMM }, {}, { pool: null }]) {
    const m = await buy(opts);
    assert.equal(trader.book()[m], undefined);
    assert.equal(trader.state.skips.find((k) => k.mint === m).kind, 'pool-coin');
  }
  assert.equal(jupiter.orders.length, quotes, 'no quote was asked');
  assert.deepEqual(trader.todayReport().skipReasons, { 'pool coin': 3 });
});

test('PC4 nopool 0: a pool coin is copied as before', async () => {
  const { trader, buy } = await setup({ noPool: 0 });
  assert.ok(trader.book()[await buy({ program: AMM })]);
});
