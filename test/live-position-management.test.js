// R1.2 (L1) + R1.3 (global live lock): after a restart the bot is in practice, and live positions that
// were already open are WATCHED by every exit check: copied sales (full and partial), stop-loss,
// take-profit, the ladder, the trailing stop, the missed-sell check and manual sales. Until R4 the live
// lock refuses every live sale: each decision is recorded as a blocked exit (coin, kind, intended
// fraction, reason), the owner is alerted (with a limit), and nothing is sold or changed. The bot never
// leaves practice in these tests: the live positions are prepared data, the bot wallet has only an
// address, and the trader's liveSwap is a recording stand-in, which must never be called.
//
// R1.3 requirement change (approved): these tests used to assert one stand-in live sale per trigger.
// They now assert the same trigger decision as a blocked-exit record, plus 0 stand-in calls; the
// amounts are checked through liveSaleAmount (the pure calculation). Execution and retries: R4.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader, liveSaleAmount } from '../src/trader.js';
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
const blocked = (t, mint, kind) => (t.state.walletRecovery?.blockedExits ?? []).filter((b) => (!mint || b.mint === mint) && (!kind || b.kind === kind));
/** What the blocked sale would have sold (the pure calculation; nothing is executed). */
const intended = (t, b) => liveSaleAmount({ fraction: b.fraction, posAmount: BigInt(t.book('live')[b.mint].amount), onChain: UNITS });
const NO_SALE = /The bot will not sell live positions while the safety lock is active\. No sale was attempted\./;

/** Nothing live happened, and the live positions are exactly as prepared. */
function nothingLive(t, swaps, jupiter, before) {
  assert.equal(swaps.length, 0, 'the live stand-in was never called');
  assert.ok(jupiter.orders.every((o) => !o.taker), 'nothing ever fetched a real (signable) order');
  if (before) assert.deepEqual(Object.keys(t.book('live')).sort(), before, 'every live position is still there');
  assert.equal(t.state.mode, 'practice');
}

test('copied full sale: blocked for the live position (recorded, alerted, not sold); the practice one is sold on paper', async () => {
  const { trader, A, mints, swaps, jupiter, alerts } = await restartedBot({ practiceToo: true });
  const [M] = mints;
  const before = JSON.stringify(trader.book('live')[M]);
  await trader.processTx(sellTx(A, M, 1000, 0), 's', [A], Date.now());
  nothingLive(trader, swaps, jupiter, [M]);
  const [b] = blocked(trader, M, 'copied');
  assert.equal(b.event, 's', 'the trader sale it was for');
  assert.equal(b.fraction, 1);
  assert.match(b.lastReason, /sold everything/);
  assert.equal(intended(trader, b), UNITS, 'it would have sold all the wallet holds');
  const after = trader.book('live')[M];
  assert.equal(after.amount, String(UNITS), 'the live position is unchanged');
  assert.deepEqual(Object.keys(JSON.parse(before)).filter((k) => k !== 'trader'), Object.keys(after).filter((k) => k !== 'trader'));
  assert.equal(trader.book('practice')[M], undefined, 'the practice position was sold (on paper), as before');
  assert.ok(lastSale(trader, M, 'practice'));
  assert.equal(lastSale(trader, M, 'live'), undefined);
  assert.equal(alerts.filter((a) => NO_SALE.test(a)).length, 1, 'one alert, saying no sale was attempted');
});

test('copied partial sales: 50%, then 30%, then the rest: three blocked records with the exact fractions; nothing sold', async () => {
  const { trader, A, mints, swaps, jupiter, alerts } = await restartedBot();
  const [M] = mints;
  await trader.processTx(sellTx(A, M, 1000, 500), 's1', [A], Date.now());
  await trader.processTx(sellTx(A, M, 500, 350), 's2', [A], Date.now());
  await trader.processTx(sellTx(A, M, 350, 0), 's3', [A], Date.now());
  nothingLive(trader, swaps, jupiter, [M]);
  const bs = blocked(trader, M, 'copied');
  assert.deepEqual(bs.map((b) => b.event), ['s1', 's2', 's3']);
  assert.deepEqual(bs.map((b) => b.fraction), [0.5, 0.3, 1]);
  // The position is not reduced (nothing was sold), so each intended amount is of the full position.
  assert.deepEqual(bs.map((b) => intended(trader, b)), [500_000n, 300_000n, 1_000_000n]);
  assert.equal(trader.book('live')[M].amount, String(UNITS));
  assert.equal(alerts.filter((a) => NO_SALE.test(a)).length, 3, 'one alert per new trader sale');
});

test('stop-loss, take-profit, trailing stop: one blocked record each, for the right reason; nothing sold', async () => {
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { stopLossPct: 40 } });
    jupiter.prices[mints[0]] = 50; // −50%
    await trader.checkExits();
    nothingLive(trader, swaps, jupiter, mints);
    assert.equal(blocked(trader).length, 1);
    assert.match(blocked(trader, mints[0], 'stop-loss')[0].lastReason, /stop-loss/);
  }
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { takeProfitPct: 50 } });
    jupiter.prices[mints[0]] = 200; // +100%
    await trader.checkExits();
    nothingLive(trader, swaps, jupiter, mints);
    assert.equal(blocked(trader).length, 1);
    assert.match(blocked(trader, mints[0], 'take-profit')[0].lastReason, /take-profit/);
  }
  {
    const { trader, mints, swaps, jupiter } = await restartedBot({ defaults: { trailingStopPct: 30 } });
    jupiter.prices[mints[0]] = 200; // up to +100%: the peak is recorded, nothing sold
    await trader.checkExits();
    assert.equal(blocked(trader).length, 0);
    jupiter.prices[mints[0]] = 130; // −35% from the peak
    await trader.checkExits();
    nothingLive(trader, swaps, jupiter, mints);
    assert.equal(blocked(trader).length, 1);
    assert.match(blocked(trader, mints[0], 'trailing')[0].lastReason, /trailing/i);
  }
});

test('the ladder: blocked as a half sale, one record however often it is checked; the ladder flag stays unset', async () => {
  const { trader, mints, swaps, jupiter, alerts } = await restartedBot({ defaults: { ladderPct: 100 } });
  const [M] = mints;
  jupiter.prices[M] = 250; // +150%
  await trader.checkExits();
  await trader.checkExits();
  await trader.checkExits();
  nothingLive(trader, swaps, jupiter, [M]);
  const bs = blocked(trader, M, 'ladder');
  assert.equal(bs.length, 1, 'one record, not one per check');
  assert.equal(bs[0].count, 3);
  assert.equal(bs[0].fraction, 0.5);
  assert.equal(intended(trader, bs[0]), UNITS / 2n, 'it would have sold half');
  assert.equal(trader.book('live')[M].ladderDone, undefined, 'not marked as done: nothing was sold');
  assert.equal(alerts.filter((a) => NO_SALE.test(a)).length, 1, 'one alert per kind per 24 h');
});

test('the missed-sell check: blocked for a live position the trader no longer holds; the position is kept', async () => {
  const { trader, rpc, A, mints, swaps, jupiter } = await restartedBot();
  rpc.tokenBalances.set(`${A}:${mints[0]}`, 0n);
  await trader.reconcile();
  nothingLive(trader, swaps, jupiter, mints);
  assert.match(blocked(trader, mints[0], 'missed-sell')[0].lastReason, /no longer holds/);
});

test('with every price exit off, copied sales and the missed-sell check are still evaluated (and blocked)', async () => {
  const { trader, rpc, A, mints, swaps, jupiter } = await restartedBot({ live: 2 });
  jupiter.prices[mints[0]] = 1; // −99%: nothing happens, all price exits are off
  await trader.checkExits();
  assert.equal(blocked(trader).length, 0);
  await trader.processTx(sellTx(A, mints[0], 1000, 0), 's', [A], Date.now());
  rpc.tokenBalances.set(`${A}:${mints[1]}`, 0n);
  await trader.reconcile();
  nothingLive(trader, swaps, jupiter, [...mints].sort());
  assert.equal(blocked(trader, mints[0], 'copied').length, 1);
  assert.equal(blocked(trader, mints[1], 'missed-sell').length, 1);
});

test('a manual sale of a live position is refused and recorded (no alert, the owner is answered directly)', async () => {
  const { trader, mints, swaps, jupiter, alerts } = await restartedBot();
  const r = await trader.sellPosition('live', mints[0], 1, 'sold from Telegram (/sell)', { kind: 'manual', source: 'telegram' });
  assert.equal(r, null);
  nothingLive(trader, swaps, jupiter, mints);
  assert.equal(blocked(trader, mints[0], 'manual')[0].event, 'telegram');
  assert.equal(alerts.length, 0);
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
