import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { detectSwaps, USDC_MINT } from '../src/parse.js';
import { tripView, vsSummary, vsSentence, traderPct, exitTag } from '../src/vs.js';
import { Store } from '../src/store.js';
import { makeTx, tb, randomAddress, tmpStore, tmpDir, FakeJupiter, FakeRpc, quietLog } from './helpers.js';
import path from 'node:path';
import fs from 'node:fs';

const SOL = 1_000_000_000;
const DEFAULTS = { buySol: 0.1, dailyLimitSol: 10, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, safetyChecks: 0 };

function setup(defaults = {}) {
  const store = tmpStore();
  const jupiter = new FakeJupiter({});
  const alerts = [];
  const trader = new CopyTrader({ store, rpc: new FakeRpc(), jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults: { ...DEFAULTS, ...defaults } });
  return { store, jupiter, alerts, trader };
}

// The trader pays exactly `sol` SOL (no rent) for `amount` units, or gets exactly `got` SOL back.
const buy = (who, mint, sol, amount) => makeTx({ keys: [who, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - sol * SOL - 5000, 50 * SOL + sol * SOL, 0], postTok: [tb(2, mint, who, amount)] });
const sell = (who, mint, got, pre, post) =>
  makeTx({ keys: [who, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL + got * SOL - 5000, 50 * SOL - got * SOL, 0], preTok: [tb(2, mint, who, pre)], postTok: post ? [tb(2, mint, who, post)] : [] });

test('a sell carries what the trader got back in SOL (USDC counted at the SOL price)', () => {
  const T = randomAddress();
  const M = randomAddress();
  const [ev] = detectSwaps(sell(T, M, 0.25, 1000, 0), T);
  assert.equal(ev.side, 'sell');
  assert.ok(Math.abs(ev.sizeSol - 0.25) < 1e-9);
  // Fomo style: the relayer pays the fee, the trader gets USDC.
  const usdc = makeTx({ keys: [randomAddress(), T, randomAddress(), randomAddress()], pre: [SOL, SOL, 0, 0], post: [SOL - 5000, SOL, 0, 0], preTok: [tb(2, M, T, 1000), tb(3, USDC_MINT, T, 0, 6)], postTok: [tb(3, USDC_MINT, T, 50_000_000, 6)] });
  const [u] = detectSwaps(usdc, T, { solPriceUsd: 200 });
  assert.ok(Math.abs(u.sizeSol - 0.25) < 1e-9, '$50 at $200 per SOL = 0.25 SOL');
  assert.equal(detectSwaps(usdc, T)[0].sizeSol, null, 'no SOL price → unknown, not zero');
});

test('copied exit: our % next to theirs; buying after them shows up as copy cost', async () => {
  const M = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, store } = setup();
  jupiter.prices[M] = 100; // lamports per unit, same as the trader paid
  await trader.addWallet(A, 'sneaky');
  await trader.processTx(buy(A, M, 0.1, 1_000_000), 'b', [A], Date.now());
  const pos = trader.book('practice')[M];
  assert.equal(pos.boughtSol, 0.1);
  assert.ok(Math.abs(pos.trader.buyPrice - 1e-7) < 1e-15, 'trader paid 100 lamports per unit');

  jupiter.prices[M] = 140; // by the time we sell, the price has slipped below what they got
  await trader.processTx(sell(A, M, 0.15, 1_000_000, 0), 's', [A], Date.now());
  assert.equal(trader.book('practice')[M], undefined);
  const [trip] = store.data.trips.practice;
  assert.equal(trip.kind, 'copied');
  assert.equal(trip.track, false, 'the trader is out: nothing more to wait for');
  const v = tripView(trip, 'sneaky');
  assert.ok(Math.abs(v.botPct - 0.4) < 1e-9);
  assert.ok(Math.abs(v.traderPct - 0.5) < 1e-9);
  assert.equal(v.tag, 'COPIED');
  assert.equal(v.verdictKind, 'bad');
  assert.equal(v.verdict, 'copying cost 10%');
});

test('stop-loss first, trader sells later: the comparison is finished then, and the owner hears whether it helped', async () => {
  const M = randomAddress();
  const A = randomAddress();
  let now = Date.now();
  const { trader, jupiter, alerts, store } = setup({ stopLossPct: 40 });
  trader.now = () => now;
  jupiter.prices[M] = 100;
  await trader.addWallet(A, 'sneaky');
  await trader.processTx(buy(A, M, 0.1, 1_000_000), 'b', [A], now);
  jupiter.prices[M] = 55; // −45%
  await trader.checkExits();
  assert.equal(trader.book('practice')[M], undefined, 'stop-loss sold');
  const trip = store.data.trips.practice[0];
  assert.equal(trip.kind, 'auto');
  assert.equal(trip.track, true, 'waiting for the trader');
  let v = tripView(trip, 'sneaky');
  assert.equal(v.tag, 'STOP');
  assert.equal(v.traderPct, null);
  assert.equal(v.verdict, 'they still hold it');

  // Half now, at −70% …
  now += 60_000;
  await trader.processTx(sell(A, M, 0.015, 1_000_000, 500_000), 's1', [A], now);
  v = tripView(trip, 'sneaky');
  assert.ok(Math.abs(v.traderPct + 0.7) < 1e-9);
  assert.equal(v.verdict, 'so far, selling early saved 25%');
  assert.ok(!alerts.some((a) => /🆚/.test(a)), 'no message until they are out');
  // … and the rest at −90%: overall −80% for them.
  now += 60_000;
  await trader.processTx(sell(A, M, 0.005, 500_000, 0), 's2', [A], now);
  v = tripView(trip, 'sneaky');
  assert.ok(Math.abs(v.traderPct + 0.8) < 1e-9);
  assert.equal(trip.track, false);
  assert.equal(v.verdict, 'selling early saved 35%');
  const msg = alerts.find((a) => /🆚/.test(a));
  assert.match(msg, /sneaky<\/b> has now sold it too: <b>-80\.0%<\/b>/);
  assert.match(msg, /The bot sold earlier \(stop-loss\) at <b>-45\.0%<\/b>, so selling early saved 35%/);

  const sum = vsSummary(store.data.trips.practice);
  assert.equal(sum.coins, 1);
  assert.ok(Math.abs(sum.botSol + 0.045) < 1e-9);
  assert.ok(Math.abs(sum.traderSol + 0.08) < 1e-9);
  assert.ok(Math.abs(sum.botPartSol - 0.035) < 1e-9);
  assert.equal(sum.mostly, "the loss came from the traders' picks; the bot's side made it smaller");
  assert.match(vsSentence(sum), /on 1 finished coin: you -0\.0450 SOL; with exactly the traders' own results -0\.0800 SOL/);
});

test("a stop-loss that sold before the coin recovered says so; a new buy by the trader ends the old comparison", async () => {
  const M = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, store } = setup({ stopLossPct: 40 });
  jupiter.prices[M] = 100;
  await trader.addWallet(A, 'a');
  await trader.processTx(buy(A, M, 0.1, 1_000_000), 'b1', [A], Date.now());
  jupiter.prices[M] = 50;
  await trader.checkExits();
  await trader.processTx(sell(A, M, 0.13, 1_000_000, 0), 's1', [A], Date.now()); // they sold at +30%
  const v = tripView(store.data.trips.practice[0], 'a');
  assert.equal(v.verdict, 'selling early cost 80%');
  assert.equal(v.verdictKind, 'bad');
  assert.equal(vsSummary(store.data.trips.practice).mostly, "the traders' picks made money; the loss came from the bot's side (buying after them, and your exit rules)");

  // A second coin: stop-loss, then the trader buys it again before selling. Their later sells
  // belong to the new buy, so the old comparison stops waiting.
  const M2 = randomAddress();
  jupiter.prices[M2] = 100;
  await trader.processTx(buy(A, M2, 0.1, 1_000_000), 'b2', [A], Date.now());
  jupiter.prices[M2] = 50;
  await trader.checkExits();
  const trip2 = store.data.trips.practice.at(-1);
  assert.equal(trip2.track, true);
  trader.setPaused(true); // so the re-buy is not copied
  await trader.processTx(buy(A, M2, 0.1, 1_000_000), 'b3', [A], Date.now());
  assert.equal(trip2.track, false);
  await trader.processTx(sell(A, M2, 0.3, 2_000_000, 0), 's2', [A], Date.now());
  assert.equal(Number(trip2.trader.soldAmount), 0, 'not counted against the old trip');
});

test('the trader buying more of a coin we hold moves their average price', async () => {
  const M = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, store } = setup();
  jupiter.prices[M] = 100;
  await trader.addWallet(A, 'a');
  await trader.processTx(buy(A, M, 0.1, 1_000_000), 'b1', [A], Date.now()); // 100 per unit
  await trader.processTx(buy(A, M, 0.3, 1_000_000), 'b2', [A], Date.now()); // 300 per unit → average 200
  assert.ok(Math.abs(trader.book('practice')[M].trader.buyPrice - 2e-7) < 1e-15);
  jupiter.prices[M] = 300;
  await trader.processTx(sell(A, M, 0.6, 2_000_000, 0), 's', [A], Date.now()); // they got 300 per unit: +50%
  const v = tripView(store.data.trips.practice[0]);
  assert.ok(Math.abs(v.traderPct - 0.5) < 1e-9);
  assert.ok(Math.abs(v.botPct - 2) < 1e-9, 'we only bought at 100, so +200%');
  assert.equal(v.verdict, 'you did 150% better than them');
});

test('positions from before v4.7 get a rough trader price from the entry gap and their cost from the history', () => {
  const store = tmpStore();
  const M = randomAddress();
  const A = randomAddress();
  store.data.wallets[A] = { name: 'old', addedAt: 1, tokenAccounts: [] };
  store.data.history.push({ t: 1, mode: 'practice', side: 'buy', mint: M, sol: 0.1, source: A });
  // Half already sold before the update: 0.05 SOL left for 500,000 units, bought 0.6% cheaper than them.
  store.data.positions.practice[M] = { mint: M, amount: '500000', costSol: 0.05, peakSol: 0.05, realizedSol: 0.003, source: A, openedAt: 1, entryGapPct: -0.6 };
  const trader = new CopyTrader({ store, rpc: new FakeRpc(), jupiter: new FakeJupiter({}), log: quietLog, defaults: DEFAULTS });
  trader.prepareTraderTracking();
  const pos = store.data.positions.practice[M];
  assert.equal(pos.boughtSol, 0.1);
  assert.equal(pos.trader.late, true);
  assert.ok(Math.abs(pos.trader.buyPrice - 1e-7 / 0.994) < 1e-15);
  trader.recordTrip('practice', pos, 'stop-loss hit (-45%)', 'auto');
  assert.equal(tripView(store.data.trips.practice[0]).approx, true);
});

test('trips are saved with the state, and an old state.json without them still loads', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'practice', wallets: {} }));
  const s = new Store(file, { log: quietLog });
  assert.deepEqual(s.data.trips, { practice: [], live: [] });
  s.data.trips.practice.push({ mint: 'x', pnlSol: 1, boughtSol: 1, trader: null, reason: 'a sold everything', kind: 'copied', closedAt: 1 });
  s.saveNow();
  assert.equal(new Store(file, { log: quietLog }).data.trips.practice.length, 1);
});

test('tags and unknown prices', () => {
  assert.equal(exitTag('stop-loss hit (-41%)'), 'STOP');
  assert.equal(exitTag('trailing stop: fell'), 'TRAIL');
  assert.equal(exitTag('take-profit ladder: sold half at +200%'), 'TP');
  assert.equal(exitTag('sneaky no longer holds it (sold while the bot was offline?)'), 'MISSED');
  assert.equal(exitTag('you sold it'), 'YOU');
  assert.equal(exitTag('sneaky sold everything'), 'COPIED');
  const missed = tripView({ boughtSol: 0.1, pnlSol: -0.02, reason: 'a no longer holds it (sold while the bot wasn\'t looking)', kind: 'auto', trader: { buyPrice: 1e-7, soldAmount: '0', soldSol: 0 } });
  assert.equal(missed.tag, 'MISSED');
  assert.equal(missed.verdict, "the bot missed their sell, so their price isn't known");
  assert.equal(traderPct(null), null);
  assert.equal(traderPct({ buyPrice: 1e-7, soldAmount: '100', soldSol: 1, unpriced: true }), null, 'one sell with no price → unknown');
  assert.equal(traderPct({ buyPrice: null, soldAmount: '100', soldSol: 1 }), null);
  assert.equal(vsSentence(vsSummary([])), 'Bot vs trader: no finished coins yet.');
  assert.equal(vsSentence(vsSummary([{ boughtSol: 0.1, pnlSol: -0.04, trader: { buyPrice: 1, soldAmount: '0', soldSol: 0 } }])), 'Bot vs trader: waiting for the traders to sell 1 coin the bot already finished.');
});

test('renaming a wallet keeps its results, size and pause; names must be unique', async () => {
  const { trader, store } = setup();
  const A = randomAddress();
  const B = randomAddress();
  await trader.addWallet(A, 'wallet3');
  await trader.addWallet(B, 'wallet4');
  trader.setWalletBuySol(A, 0.05);
  trader.walletScore('practice', A).wins = 2;
  store.data.wallets[A].paused = true;
  assert.equal(trader.renameWallet(A, '  sneaky   one '), 'sneaky one');
  assert.equal(trader.walletName(A), 'sneaky one');
  assert.equal(store.data.wallets[A].buySol, 0.05);
  assert.equal(store.data.wallets[A].paused, true);
  assert.equal(store.data.walletStats.practice[A].wins, 2);
  assert.equal(trader.findWallet('SNEAKY ONE'), A);
  assert.throws(() => trader.renameWallet(B, 'Sneaky One'), /already used/);
  assert.throws(() => trader.renameWallet(B, '   '), /Type a name/);
  trader.renameWallet(B, A); // an address as a name is cut to 30 characters, so it can never hijack the real address
  assert.equal(trader.findWallet(A), A);
  assert.equal(trader.walletName(B).length, 30);
  assert.equal(trader.renameWallet(A, 'sneaky one'), 'sneaky one', 'renaming to its own name is fine');
});
