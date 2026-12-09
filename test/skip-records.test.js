// Skip records for the five refusals that only had a notice (approved 9 Dec): a stale SOL price (4b),
// too late to copy (4c), max open positions, the daily loss limit and the daily limit (setting or hard
// limit). Each refused buy now leaves a skip entry with the reason, the trader's transaction and the
// skipped counts. The decision itself, the notices and the limits are unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader, MAX_COPY_AGE_MS, SOL_PRICE_MAX_AGE_MS } from '../src/trader.js';
import { USDC_MINT } from '../src/parse.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-06T12:00:00Z');

const solBuyTx = (trader, mint, { sol = 1, amount = 1_000_000, blockTime } = {}) => ({
  ...makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - sol * SOL - 5000 - RENT, 50 * SOL + sol * SOL, RENT], postTok: [tb(2, mint, trader, amount)] }),
  ...(blockTime != null ? { blockTime } : {}),
});

const usdBuyTx = (trader, mint, { usd = 140, amount = 1_000_000 } = {}) =>
  makeTx({
    keys: [trader, randomAddress(), randomAddress(), randomAddress()],
    pre: [10 * SOL, 0, 0, 0],
    post: [10 * SOL - 5000, 0, 0, 0],
    preTok: [tb(1, USDC_MINT, trader, 1000 * 1e6)],
    postTok: [tb(1, USDC_MINT, trader, (1000 - usd) * 1e6), tb(2, mint, trader, amount)],
  });

async function setup({ defaults: extra = {}, hardLimits = {}, record = true } = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  jupiter.prices[USDC_MINT] = SOL / 140e6;
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, hardLimits, now: () => clock });
  if (!record) trader.recordSkip = () => {}; // the bot as it was before this change, for comparison
  const owner = randomAddress();
  await trader.addWallet(owner, 'tester');
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000;
    return m;
  };
  const buys = () => jupiter.orders.filter((o) => o.outputMint !== USDC_MINT && o.inputMint === 'So11111111111111111111111111111111111111112').length;
  const skips = (kind) => trader.state.skips.filter((k) => k.kind === kind);
  return { trader, jupiter, rpc, alerts, owner, coin, buys, skips, tick: (ms) => (clock += ms), now: () => clock };
}

/** The common shape of a new skip record. */
function assertRecord(rec, { owner, mint, sig, kind, reason }) {
  assert.ok(rec, `a ${kind} skip record exists`);
  assert.equal(rec.kind, kind);
  assert.equal(rec.mode, 'practice');
  assert.equal(rec.source, owner);
  assert.equal(rec.mint, mint);
  assert.equal(rec.traderSig, sig);
  assert.equal(typeof rec.t, 'number');
  assert.match(rec.reason, reason);
}

test('K1 stale SOL price: each refused dollar-paid buy leaves a skip record; the hourly notice is unchanged', async () => {
  const { trader, owner, coin, buys, alerts, skips, now } = await setup();
  const a = coin();
  await trader.processTx(usdBuyTx(owner, a), 'u1', [owner], now());
  assert.equal(trader.book()[a], undefined, 'still refused');
  assert.equal(buys(), 0);
  assertRecord(skips('stale-price')[0], { owner, mint: a, sig: 'u1', kind: 'stale-price', reason: /paid in dollars and I have no SOL price yet/ });

  await trader.refreshSolPrice();
  trader.solPriceAt = now() - SOL_PRICE_MAX_AGE_MS - 60_000; // 21 minutes old
  const b = coin();
  await trader.processTx(usdBuyTx(owner, b), 'u2', [owner], now());
  assert.equal(trader.book()[b], undefined);
  assertRecord(skips('stale-price')[1], { owner, mint: b, sig: 'u2', kind: 'stale-price', reason: /my SOL price is 21 minutes old/ });
  assert.equal(trader.state.stats.practice.skipped, 2, 'counted as skipped on purpose');
  assert.equal(trader.walletScore('practice', owner).skipped, 2, "and on the trader's scorecard");
  assert.equal(alerts.filter((x) => /paid in dollars/.test(x)).length, 1, 'still one notice per hour');
});

test('K2 too late (first check): a skip record with the age; no buy', async () => {
  const { trader, owner, coin, buys, alerts, skips, now } = await setup();
  const late = coin();
  await trader.processTx(solBuyTx(owner, late, { blockTime: (now() - MAX_COPY_AGE_MS - 1000) / 1000 }), 'sig-late', [owner], now());
  assert.equal(trader.book()[late], undefined);
  assert.equal(buys(), 0);
  assertRecord(skips('too-late')[0], { owner, mint: late, sig: 'sig-late', kind: 'too-late', reason: /too late to copy: their trade was 121 s old/ });
  assert.equal(skips('too-late').length, 1);
  assert.equal(alerts.filter((a) => /Skipped a buy by <b>tester<\/b>: their trade was 121 s old/.test(a)).length, 1, 'notice unchanged');
});

test('K3 too late (second check, after slow safety reads): one skip record, nothing bought', async () => {
  const { trader, rpc, owner, coin, skips, tick, now } = await setup();
  const slow = rpc.getMintInfo;
  rpc.getMintInfo = async (m) => {
    tick(MAX_COPY_AGE_MS + 1000);
    return slow(m);
  };
  const a = coin();
  await trader.processTx(solBuyTx(owner, a), 'sig-slow', [owner], now());
  assert.equal(trader.book()[a], undefined);
  assert.equal(trader.state.history.filter((h) => h.side === 'buy').length, 0, 'the buy itself never happened (only a price quote was asked for)');
  assert.equal(skips('too-late').length, 1, 'recorded once');
  assertRecord(skips('too-late')[0], { owner, mint: a, sig: 'sig-slow', kind: 'too-late', reason: /too late to copy/ });
});

test('K4 max open positions: a skip record for each refused buy; open positions untouched', async () => {
  const { trader, owner, coin, buys, alerts, skips, now } = await setup({ defaults: { maxOpenPositions: 1 } });
  const a = coin();
  await trader.processTx(solBuyTx(owner, a), 's1', [owner], now());
  assert.ok(trader.book()[a]);
  const b = coin();
  const c = coin();
  await trader.processTx(solBuyTx(owner, b), 's2', [owner], now());
  await trader.processTx(solBuyTx(owner, c), 's3', [owner], now());
  assert.deepEqual(Object.keys(trader.book()), [a], 'still only the first coin');
  assert.equal(buys(), 1);
  assert.equal(skips('max-positions').length, 2);
  assertRecord(skips('max-positions')[0], { owner, mint: b, sig: 's2', kind: 'max-positions', reason: /already has 1 open positions \(your max\)/ });
  assert.equal(skips('max-positions')[1].mint, c);
  assert.equal(alerts.filter((x) => /open positions \(your max\)/.test(x)).length, 1, 'still one notice per 3 hours');
});

test('K5 daily loss limit: a skip record with the loss; the limit still stops buys', async () => {
  const { trader, owner, coin, buys, alerts, skips, now } = await setup({ defaults: { dailyLossLimitSol: 0.5 } });
  trader.daily().pnl.practice = -0.6;
  const a = coin();
  await trader.processTx(solBuyTx(owner, a), 'L1', [owner], now());
  assert.equal(trader.book()[a], undefined);
  assert.equal(buys(), 0);
  assertRecord(skips('daily-loss')[0], { owner, mint: a, sig: 'L1', kind: 'daily-loss', reason: /daily loss limit reached: today's closed trades lost 0\.6000 SOL \(your limit is 0\.5000\)/ });
  assert.equal(alerts.filter((x) => /Daily loss limit reached/.test(x)).length, 1);
});

test('K6 daily limit (your setting): a skip record says spent, buy size and limit; the limit still holds', async () => {
  const { trader, owner, coin, buys, skips, now } = await setup({ defaults: { dailyLimitSol: 0.25 } });
  const mints = [coin(), coin(), coin()];
  for (const [i, m] of mints.entries()) await trader.processTx(solBuyTx(owner, m), `d${i}`, [owner], now());
  assert.equal(buys(), 2, '0.1 + 0.1 fits, a third 0.1 would pass 0.25');
  assert.equal(trader.daily().spent.practice, 0.2);
  assertRecord(skips('daily-limit')[0], { owner, mint: mints[2], sig: 'd2', kind: 'daily-limit', reason: /^daily limit reached: spent 0\.2000 SOL today, and this buy of 0\.1000 SOL would go over 0\.2500 SOL$/ });
});

test('K7 hard daily limit (HARD_MAX_DAILY): the skip record names the hard limit; a high setting does not lift it', async () => {
  const { trader, owner, coin, buys, alerts, skips, now } = await setup({ defaults: { dailyLimitSol: 60 }, hardLimits: { maxDailySol: 0.25 } });
  const mints = [coin(), coin(), coin()];
  for (const [i, m] of mints.entries()) await trader.processTx(solBuyTx(owner, m), `h${i}`, [owner], now());
  assert.equal(buys(), 2);
  assertRecord(skips('daily-limit')[0], { owner, mint: mints[2], sig: 'h2', kind: 'daily-limit', reason: /daily hard limit \(HARD_MAX_DAILY\) reached: .* would go over 0\.2500 SOL/ });
  assert.ok(alerts.some((x) => /This is the hard limit per day \(HARD_MAX_DAILY/.test(x)), 'notice unchanged');
});

test('K8 buys running at the same moment: the claim still lets only what fits through; each refusal is recorded', async () => {
  const { trader, owner, coin, buys, skips, now } = await setup({ defaults: { dailyLimitSol: 0.25 } });
  const mints = [coin(), coin(), coin(), coin()];
  await Promise.all(mints.map((m, i) => trader.processTx(solBuyTx(owner, m), `p${i}`, [owner], now())));
  assert.equal(buys(), 2, 'no more than the limit allows, even all at once');
  assert.equal(Object.keys(trader.book()).length, 2);
  assert.equal(skips('daily-limit').length, 2);
  assert.ok(skips('daily-limit').every((k) => /buys still running/.test(k.reason)), 'the reason counts the buys still running');
});

test('K9 the records change no decision: the same trades give the same buys, positions, spending and notices without them', async () => {
  // The trades: two stale-price and two too-late refusals, four buys (0.4 of the 0.45 SOL daily limit),
  // one refused by max positions (4); then max positions goes to 20 and today's loss passes the loss
  // limit: one refused by the loss limit; then the loss is cleared: one refused by the daily limit.
  const run = async (record) => {
    const w = await setup({ defaults: { maxOpenPositions: 4, dailyLimitSol: 0.45, dailyLossLimitSol: 1 }, record });
    const { trader, owner, coin, tick, now } = w;
    const plan = ['usd', 'sol', 'late', 'sol', 'usd', 'sol', 'late', 'sol', 'sol', 'loss', 'daily'];
    for (const [i, kind] of plan.entries()) {
      if (kind === 'loss') {
        trader.state.overrides = { ...trader.state.overrides, maxOpenPositions: 20 };
        trader.daily().pnl.practice = -1.2;
      }
      if (kind === 'daily') trader.daily().pnl.practice = 0;
      const m = coin();
      const tx = kind === 'usd' ? usdBuyTx(owner, m) : solBuyTx(owner, m, kind === 'late' ? { blockTime: (now() - MAX_COPY_AGE_MS - 5000) / 1000 } : {});
      await trader.processTx(tx, `r${i}`, [owner], now());
      tick(1000);
    }
    const kinds = {};
    for (const k of trader.state.skips) kinds[k.kind] = (kinds[k.kind] ?? 0) + 1;
    return { orders: w.jupiter.orders.length, book: Object.keys(trader.book()).sort().length, spent: trader.daily().spent.practice, alerts: w.alerts, skips: trader.state.skips.length, kinds, maxpos: trader.settings().maxOpenPositions };
  };
  const before = await run(false);
  const after = await run(true);
  assert.equal(after.maxpos, 20, 'the setting change reached the bot');
  assert.equal(after.orders, before.orders);
  assert.equal(after.book, before.book);
  assert.equal(after.book, 4);
  assert.equal(after.spent, before.spent);
  const same = (a) => a.map((x) => x.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, 'X'));
  assert.deepEqual(same(after.alerts), same(before.alerts), 'the same notices');
  assert.equal(before.skips, 0, 'without the helper these refusals left nothing');
  assert.deepEqual(after.kinds, { 'stale-price': 2, 'too-late': 2, 'max-positions': 1, 'daily-loss': 1, 'daily-limit': 1 }, 'every refusal recorded once, all five kinds');
});

test('K10 the skip list stays capped at 100 entries', async () => {
  const { trader, owner, coin, now } = await setup({ defaults: { maxOpenPositions: 1 } });
  await trader.processTx(solBuyTx(owner, coin()), 'first', [owner], now());
  for (let i = 0; i < 130; i++) await trader.processTx(solBuyTx(owner, coin()), `m${i}`, [owner], now());
  assert.equal(trader.state.skips.length, 100);
  assert.equal(trader.state.skips.at(-1).traderSig, 'm129', 'the newest are kept');
  assert.equal(trader.state.stats.practice.skipped, 130, 'the count is not capped');
});

test('skip records leave the live lock permanently on', () => {
  assert.equal(LIVE_LOCK, true);
});
