// v4.15.0 coin rules per wallet: one wallet's pool coins and market-cap range, while every other trader keeps the
// normal nopool and maxmcap. Through the copy engine in practice mode with fakes. Nothing reaches the internet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { Commands } from '../src/commands.js';
import { RUG_DEFAULTS, isWallet } from '../src/rug-guard.js';
import { marketCapBlock } from '../src/entry-rules.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-24T06:00:00Z');
const BAG = 2_000_000_000_000;
const AMM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const wallet = () => { for (;;) { const a = randomAddress(); if (isWallet(a)) return a; } };
const poolAddress = () => { for (;;) { const a = randomAddress(); if (!isWallet(a)) return a; } };

/** The trader buys BAG of a pool coin worth `cap` SOL in all. */
function buyTx(trader, mint, cap) {
  const pool = poolAddress();
  const paid = Math.round((cap / 1e15) * SOL * BAG);
  const tx = makeTx({ keys: [trader, pool, randomAddress(), randomAddress()], pre: [100 * SOL, 80 * SOL, RENT, RENT], post: [100 * SOL - paid - 5000, 80 * SOL + paid, RENT, RENT], preTok: [tb(3, mint, pool, 500e12)], postTok: [tb(2, mint, trader, BAG), tb(3, mint, pool, 500e12 - BAG)] });
  tx.meta.innerInstructions = [{ index: 0, instructions: [{ programId: AMM, accounts: [mint, pool, trader] }] }];
  return tx;
}

async function setup() {
  const jupiter = new FakeJupiter();
  const [A, B] = [wallet(), wallet()];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, traderMaxOpen: 0, traderMaxSol: 0, noPool: 1, maxMcapSol: 300, onlyPump: 0 };
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async () => {}, log: quietLog, defaults, now: () => T0 });
  await trader.addWallet(A, 'alpha');
  await trader.addWallet(B, 'bravo');
  let n = 0;
  /** 'copied', or the kind of the skip. */
  const buy = async (who, cap, end = 'pump') => {
    const mint = randomAddress().slice(0, -4) + end;
    jupiter.prices[mint] = (cap / 1e15) * SOL;
    await trader.processTx(buyTx(who, mint, cap), `b${++n}`, [who], T0);
    return trader.book()[mint] ? 'copied' : trader.state.skips.find((k) => k.mint === mint)?.kind;
  };
  return { trader, A, B, buy };
}

test('WR1 one wallet: its pool coins in its own market-cap range are copied; the other wallet keeps the normal rules', async () => {
  const { trader, A, B, buy } = await setup();
  assert.equal(await buy(A, 500), 'pool-coin');
  assert.deepEqual(trader.setWalletCoinRules(A, { pools: true, mcap: 1000, mcapMin: 400 }), { pools: true, mcap: 1000, mcapMin: 400 });
  assert.equal(await buy(A, 500), 'copied');
  assert.equal(await buy(A, 350), 'market-cap', 'below its minimum');
  assert.equal(await buy(A, 1200), 'market-cap', 'above its maximum');
  assert.equal(await buy(B, 500), 'pool-coin');
  assert.equal(await buy(B, 100), 'pool-coin');
  assert.deepEqual(trader.settings().noPool, 1, 'the normal setting is unchanged');
});

test('WR2 each rule alone, and back to normal', async () => {
  const { trader, A, buy } = await setup();
  trader.setWalletCoinRules(A, { pools: true });
  assert.equal(await buy(A, 500), 'market-cap', 'the normal limit (300) still counts');
  assert.equal(await buy(A, 200), 'copied');
  trader.setWalletCoinRules(A, { mcap: 1000 });
  assert.deepEqual(trader.coinRulesFor(A), { pools: true, mcap: 1000, mcapMin: null }, 'a rule left out stays');
  assert.equal(await buy(A, 500), 'copied');
  trader.setWalletCoinRules(A, { pools: null, mcap: 0, mcapMin: 0 });
  assert.deepEqual(trader.coinRulesFor(A), { pools: null, mcap: null, mcapMin: null });
  assert.equal(await buy(A, 200), 'pool-coin');
});

test('WR3 bad values change nothing; adding the wallet again keeps its rules', async () => {
  const { trader, A } = await setup();
  trader.setWalletCoinRules(A, { pools: true, mcap: 1000, mcapMin: 400 });
  const same = () => assert.deepEqual(trader.coinRulesFor(A), { pools: true, mcap: 1000, mcapMin: 400 });
  for (const bad of [{ pools: 'yes' }, { mcap: -1 }, { mcap: 'abc' }, { mcap: 2e6 }, { mcapMin: 1000 }, { mcap: 300 }]) assert.throws(() => trader.setWalletCoinRules(A, bad), Error, JSON.stringify(bad));
  assert.throws(() => trader.setWalletCoinRules(wallet(), { pools: true }), /Not copying that wallet/);
  same();
  await trader.addWallet(A, 'alpha2');
  same();
});

test('WR4 with a minimum, a coin of unknown market cap is not copied', async () => {
  const { trader, A, buy } = await setup();
  assert.match(marketCapBlock(null, { minMcapSol: 400 }), /unknown/);
  assert.equal(marketCapBlock(null, { maxMcapSol: 400 }), null, 'without one, as before');
  trader.setWalletCoinRules(A, { pools: true, mcap: 1000, mcapMin: 400 });
  assert.equal(await buy(A, 500, 'abcd'), 'market-cap');
});

test('WR5 Telegram: /pools and /mcap set, show and clear the rules', async () => {
  const { trader, A } = await setup();
  const sent = [];
  const tg = { send: async (text) => sent.push(text), edit: async () => {}, editButtons: async () => {} };
  const cmd = new Commands({ trader, tg, keypair: null, rpc: null, stream: null, log: quietLog });
  await cmd.handle('pools', ['alpha', 'on']);
  assert.match(sent.at(-1), /pool coins are copied too/);
  await cmd.handle('mcap', ['alpha', '400-1000']);
  assert.match(sent.at(-1), /from 400 to 1000 SOL/);
  assert.deepEqual(trader.coinRulesFor(A), { pools: true, mcap: 1000, mcapMin: 400 });
  assert.match(cmd.walletsView().text, /alpha<\/b>[^\n]*pool coins on · market cap from 400 SOL · market cap under 1000 SOL/);
  await cmd.handle('mcap', ['alpha', '1000-400']);
  assert.match(sent.at(-1), /^❌/);
  await cmd.handle('mcap', ['alpha', 'normal']);
  await cmd.handle('pools', ['alpha', 'normal']);
  assert.deepEqual(trader.coinRulesFor(A), { pools: null, mcap: null, mcapMin: null });
  await cmd.handle('pools', ['nobody', 'on']);
  assert.match(sent.at(-1), /^Usage/);
  assert.equal(cmd.isRerunnable('mcap') && cmd.isRerunnable('pools'), true);
  assert.equal(cmd.groupOf({ cmd: 'mcap', args: ['alpha', '400-1000'] }), `wallet-mcap:${A}`);
});
