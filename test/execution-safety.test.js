// Step 4b and 4c (approved 30 Nov): execution safety for copied buys, in practice mode.
// 4b: a buy the trader paid for in dollars (USDC/USDT) is copied only with a fresh SOL price.
// 4c: a copied buy is skipped when the trader's trade is older than 120 s; sells are never skipped for age.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader, MAX_COPY_AGE_MS, SOL_PRICE_MAX_AGE_MS } from '../src/trader.js';
import { USDC_MINT } from '../src/parse.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-06T12:00:00Z');

/** A trader who paid `sol` SOL for `amount` raw units (6 decimals) of `mint`. */
const solBuyTx = (trader, mint, { sol = 1, amount = 1_000_000, blockTime } = {}) => ({
  ...makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - sol * SOL - 5000 - RENT, 50 * SOL + sol * SOL, RENT], postTok: [tb(2, mint, trader, amount)] }),
  ...(blockTime != null ? { blockTime } : {}),
});

/** A trader who paid `usd` USDC for `amount` raw units of `mint` (only the network fee in SOL). */
const usdBuyTx = (trader, mint, { usd = 140, amount = 1_000_000, blockTime } = {}) => ({
  ...makeTx({
    keys: [trader, randomAddress(), randomAddress(), randomAddress()],
    pre: [10 * SOL, 0, 0, 0],
    post: [10 * SOL - 5000, 0, 0, 0],
    preTok: [tb(1, USDC_MINT, trader, 1000 * 1e6)],
    postTok: [tb(1, USDC_MINT, trader, (1000 - usd) * 1e6), tb(2, mint, trader, amount)],
  }),
  ...(blockTime != null ? { blockTime } : {}),
});

/** The trader sold everything they had of `mint` for 0.5 SOL. */
const sellTx = (trader, mint, pre, { blockTime } = {}) => ({
  ...makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, pre)], postTok: [] }),
  ...(blockTime != null ? { blockTime } : {}),
});

async function setup() {
  let clock = T0;
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  jupiter.prices[USDC_MINT] = SOL / 140e6; // 1 SOL = $140 for the price refresh
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1 };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  const owner = randomAddress();
  await trader.addWallet(owner, 'tester');
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000; // lamports per raw unit: the trader's own price (1 SOL / 1,000,000 units)
    return m;
  };
  const buys = () => jupiter.orders.filter((o) => o.outputMint !== USDC_MINT && o.inputMint === 'So11111111111111111111111111111111111111112').length;
  return { trader, jupiter, rpc, alerts, owner, coin, buys, tick: (ms) => (clock += ms), now: () => clock };
}

test('4c: a copied buy older than 120 s (by its block time) is skipped; 120 s or newer is copied', async () => {
  const { trader, owner, coin, buys, alerts, now } = await setup();
  const late = coin();
  await trader.processTx(solBuyTx(owner, late, { blockTime: (now() - MAX_COPY_AGE_MS - 1000) / 1000 }), 'sig-late', [owner], now());
  assert.equal(trader.book()[late], undefined, 'not bought');
  assert.equal(buys(), 0, 'no buy order was even asked for');
  assert.equal(alerts.filter((a) => /Skipped a buy by <b>tester<\/b>: their trade was 121 s old/.test(a)).length, 1);

  const edge = coin();
  await trader.processTx(solBuyTx(owner, edge, { blockTime: (now() - MAX_COPY_AGE_MS) / 1000 }), 'sig-edge', [owner], now());
  assert.ok(trader.book()[edge], 'exactly 120 s old is still copied');

  const fresh = coin();
  await trader.processTx(solBuyTx(owner, fresh, { blockTime: (now() - 5000) / 1000 }), 'sig-fresh', [owner], now());
  assert.ok(trader.book()[fresh], 'a 5 s old trade is copied');
  assert.equal(MAX_COPY_AGE_MS, 120_000);
});

test('4c: without a block time, the age counts from when the trade reached the bot, measured when the bot would buy', async () => {
  const { trader, owner, coin, rpc, tick, now } = await setup();
  const a = coin();
  await trader.processTx(solBuyTx(owner, a), 'sig-a', [owner], now() - MAX_COPY_AGE_MS - 1);
  assert.equal(trader.book()[a], undefined, 'reached us 120.001 s ago: skipped');

  // Slow loading counts: the notice arrived now, but loading the transaction took 121 s.
  const b = coin();
  rpc.txs.set('sig-b', solBuyTx(owner, b));
  const loaded = rpc.waitForTransaction.bind(rpc);
  rpc.waitForTransaction = async (sig) => {
    tick(MAX_COPY_AGE_MS + 1000);
    return loaded(sig);
  };
  await trader.onSignature('sig-b', owner, now());
  assert.equal(trader.book()[b], undefined, 'too late once loaded: skipped');

  rpc.waitForTransaction = loaded;
  const c = coin();
  rpc.txs.set('sig-c', solBuyTx(owner, c));
  await trader.onSignature('sig-c', owner, now());
  assert.ok(trader.book()[c], 'loaded at once: copied');
});

test('4c: sells are never skipped for age, and a trade time in the future (clock behind) is not "old"', async () => {
  const { trader, owner, coin, now } = await setup();
  const m = coin();
  await trader.processTx(solBuyTx(owner, m, { blockTime: now() / 1000 }), 'sig-buy', [owner], now());
  assert.ok(trader.book()[m]);
  await trader.processTx(sellTx(owner, m, 1_000_000, { blockTime: (now() - 10 * 60_000) / 1000 }), 'sig-sell', [owner], now() - 10 * 60_000);
  assert.equal(trader.book()[m], undefined, 'a 10-minute-old sell is still copied');

  const f = coin();
  await trader.processTx(solBuyTx(owner, f, { blockTime: (now() + 5 * 60_000) / 1000 }), 'sig-future', [owner], now());
  assert.ok(trader.book()[f], 'block time 5 min ahead of this computer: copied');
});

test('4c regression: a missing, invalid or future block time never makes a late arrival look fresh', async () => {
  const { trader, owner, coin, now } = await setup();
  const late = now() - MAX_COPY_AGE_MS - 1; // reached the bot 120.001 s ago
  const cases = [['missing', undefined], ['null', null], ['0', 0], ['negative', -5], ['text', '1700000000'], ['NaN', NaN], ['5 min ahead', (now() + 300_000) / 1000], ['year 2100', Date.parse('2100-01-01') / 1000]];
  for (const [name, bt] of cases) {
    const m = coin();
    const tx = solBuyTx(owner, m);
    if (bt !== undefined) tx.blockTime = bt;
    await trader.processTx(tx, `r-${name}`, [owner], late);
    assert.equal(trader.book()[m], undefined, `block time ${name}: skipped (age counted from arrival)`);
  }
  // The same values with a fresh arrival are copied: an unusable block time alone is not a reason to skip.
  for (const [name, bt] of cases) {
    const m = coin();
    const tx = solBuyTx(owner, m);
    if (bt !== undefined) tx.blockTime = bt;
    await trader.processTx(tx, `f-${name}`, [owner], now());
    assert.ok(trader.book()[m], `block time ${name}, just arrived: copied`);
  }
});

test('4c regression: the transaction-stream path (no block time) counts from arrival, and the age is checked again just before buying', async () => {
  const { trader, owner, coin, jupiter, buys, tick, now } = await setup();
  const a = coin();
  await trader.onTransaction(solBuyTx(owner, a), 't1', now() - MAX_COPY_AGE_MS - 1);
  assert.equal(trader.book()[a], undefined, 'arrived 120.001 s ago: skipped');

  // Arrived 100 s ago (passes the first check), then the safety check takes 21 s: too late to buy.
  const b = coin();
  const mintInfo = trader.rpc.getMintInfo;
  trader.rpc.getMintInfo = async (...x) => {
    tick(21_000);
    return mintInfo(...x);
  };
  await trader.onTransaction(solBuyTx(owner, b), 't2', now() - 100_000);
  trader.rpc.getMintInfo = mintInfo;
  assert.equal(trader.book()[b], undefined, 'slow safety check pushed it past 120 s: not bought');

  // Arrived 100 s ago, then the price quote takes 21 s: too late to buy.
  const c = coin();
  const order = jupiter.order.bind(jupiter);
  jupiter.order = async (q) => {
    if (q.outputMint === c) tick(21_000);
    return order(q);
  };
  await trader.onTransaction(solBuyTx(owner, c), 't3', now() - 100_000);
  jupiter.order = order;
  assert.equal(trader.book()[c], undefined, 'slow quote pushed it past 120 s: not bought');
  assert.equal(buys(), 2, 'b and c each asked for a quote only; neither was filled (both books are empty above)');

  // Arrived 100 s ago and decided at once: copied.
  const d = coin();
  await trader.onTransaction(solBuyTx(owner, d), 't4', now() - 100_000);
  assert.ok(trader.book()[d], 'within 120 s at the buy itself: copied');
});

test('4c regression: a buy handed over without a trade time counts its age from when it was received', async () => {
  const { trader, owner, coin, now } = await setup();
  const ev = (mint) => ({ side: 'buy', mint, amount: 1_000_000n, sizeSol: 1, usdChange: 0, solChange: -1 });
  const a = coin();
  await trader.copyBuy(owner, ev(a), 'd1', now() - MAX_COPY_AGE_MS - 1);
  assert.equal(trader.book()[a], undefined, 'received 120.001 s ago: skipped');
  const b = coin();
  await trader.copyBuy(owner, ev(b), 'd2', now());
  assert.ok(trader.book()[b], 'received now: copied');
});

test('4c: the skip notice is sent at most once an hour; every skip is still logged', async () => {
  const { trader, owner, coin, alerts, tick, now } = await setup();
  const old = () => solBuyTx(owner, coin(), { blockTime: (now() - 10 * 60_000) / 1000 });
  await trader.processTx(old(), 's1', [owner], now());
  await trader.processTx(old(), 's2', [owner], now());
  assert.equal(alerts.filter((a) => /Skipped a buy/.test(a)).length, 1);
  tick(3_600_000);
  await trader.processTx(old(), 's3', [owner], now());
  assert.equal(alerts.filter((a) => /Skipped a buy/.test(a)).length, 2);
  assert.equal(Object.keys(trader.book()).length, 0);
});

test('4b: a dollar-paid buy is refused without a SOL price, copied with a fresh one', async () => {
  const { trader, owner, coin, buys, alerts, now } = await setup();
  const a = coin();
  await trader.processTx(usdBuyTx(owner, a), 'u1', [owner], now());
  assert.equal(trader.book()[a], undefined, 'no SOL price yet: not bought');
  assert.equal(buys(), 0, 'no buy order was asked for');
  assert.ok(alerts.some((a2) => /they paid in dollars and I have no SOL price yet/.test(a2)));

  await trader.refreshSolPrice();
  assert.equal(trader.solPriceUsd, 140);
  assert.equal(trader.solPriceAt, now());
  const b = coin();
  await trader.processTx(usdBuyTx(owner, b), 'u2', [owner], now());
  assert.ok(trader.book()[b], 'fresh price: copied');
});

test('4b: the price is fresh for exactly 20 minutes; older is refused (the notice says how old)', async () => {
  const { trader, owner, coin, alerts, tick, now } = await setup();
  await trader.refreshSolPrice();
  tick(SOL_PRICE_MAX_AGE_MS);
  const a = coin();
  await trader.processTx(usdBuyTx(owner, a), 'u1', [owner], now());
  assert.ok(trader.book()[a], '20 minutes old: still fresh');
  tick(1);
  const b = coin();
  await trader.processTx(usdBuyTx(owner, b), 'u2', [owner], now());
  assert.equal(trader.book()[b], undefined, '20 minutes and 1 ms: stale');
  assert.ok(alerts.some((x) => /my SOL price is 20 minutes old/.test(x)));
  assert.equal(SOL_PRICE_MAX_AGE_MS, 20 * 60_000);
});

test('4b: a failed or nonsensical price refresh keeps the old age; SOL-paid buys never need the price', async () => {
  const { trader, owner, coin, jupiter, tick, now } = await setup();
  await trader.refreshSolPrice();
  const at = trader.solPriceAt;
  tick(21 * 60_000);
  jupiter.prices[USDC_MINT] = Infinity; // the quote answers 0 dollars
  await assert.rejects(trader.refreshSolPrice(), /unusable SOL price/);
  assert.equal(trader.solPriceAt, at, 'a bad answer does not count as fresh');
  assert.equal(trader.solPriceUsd, 140, 'and does not replace the last good price');
  const a = coin();
  await trader.processTx(usdBuyTx(owner, a), 'u1', [owner], now());
  assert.equal(trader.book()[a], undefined, 'still stale: refused');

  const s = coin();
  await trader.processTx(solBuyTx(owner, s), 's1', [owner], now());
  assert.ok(trader.book()[s], 'paid in SOL: copied even with a stale price');

  // Dollar dust (under $0.50, e.g. a rounding change) on a SOL-paid buy is not a dollar-paid buy.
  const d = coin();
  const tx = solBuyTx(owner, d);
  tx.meta.preTokenBalances.push(tb(1, USDC_MINT, owner, 1_000_000));
  tx.meta.postTokenBalances.push(tb(1, USDC_MINT, owner, 700_000)); // -$0.30
  await trader.processTx(tx, 's2', [owner], now());
  assert.ok(trader.book()[d], 'SOL buy with $0.30 dust: copied');
});

test('4b and 4c leave the live lock permanently on', () => {
  assert.equal(LIVE_LOCK, true);
});
