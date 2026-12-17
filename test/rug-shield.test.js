// v4.9.0 rug shield through the copy engine (CopyTrader with fake Jupiter and RPC, practice mode):
// what is skipped and why, the per-trader limits, the crash exit, the circuit breaker (pause + sell the
// trader's other coins), the sleep notice, RugCheck (blocks on danger, never on failure), and the
// dashboard's view. Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CopyTrader, SLEEP_GAP_MS } from '../src/trader.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { rugView } from '../src/dashboard.js';
import { protectionsLine } from '../src/index.js';
import { encode } from '../src/base58.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-18T12:00:00Z');

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

/** The trader pays 1 SOL for 1,000,000 raw tokens (1000 lamports each). Optionally another wallet sells
 *  them those tokens in the same transaction (a wash trade), or the trader already held some. */
function buyTx(trader, mint, { washSeller = null, held = 0 } = {}) {
  const keys = [trader, randomAddress(), randomAddress(), ...(washSeller ? [washSeller] : [])];
  const preTok = held ? [tb(2, mint, trader, held)] : [];
  const postTok = [tb(2, mint, trader, held + 1_000_000)];
  if (washSeller) {
    preTok.push(tb(3, mint, washSeller, 5_000_000));
    postTok.push(tb(3, mint, washSeller, 4_000_000));
  }
  const n = keys.length;
  return makeTx({ keys, pre: [10 * SOL, 50 * SOL, 0, ...Array(n - 3).fill(SOL)], post: [10 * SOL - SOL - 5000 - RENT, 50 * SOL + SOL, RENT, ...Array(n - 3).fill(SOL)], preTok, postTok });
}
function sellTx(trader, mint) {
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10 * SOL + SOL / 2, 50 * SOL - SOL / 2 - 5000, RENT], preTok: [tb(2, mint, trader, 1_000_000)], postTok: [tb(2, mint, trader, 0)] });
}

async function setup(extra = {}, { rugcheck = null } = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: rugcheck ? 1 : 0, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock, rugcheck });
  const A = wallet();
  const B = wallet();
  await trader.addWallet(A, 'alpha');
  await trader.addWallet(B, 'bravo');
  let n = 0;
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000;
    return m;
  };
  const buy = async (who, mint, opts) => trader.processTx(buyTx(who, mint, opts), `b${++n}`, [who], clock);
  const sell = async (who, mint) => trader.processTx(sellTx(who, mint), `s${++n}`, [who], clock);
  const skips = (kind) => trader.state.skips.filter((k) => k.kind === kind);
  return { trader, jupiter, rpc, alerts, A, B, coin, buy, sell, skips, tick: (ms) => (clock += ms), now: () => clock };
}

test('RS1 a wash-trade buy is not copied: the skip says which check and which wallet; a clean buy is copied with "Rug shield: PASSED"', async () => {
  const { trader, A, coin, buy, skips, alerts } = await setup();
  const seller = wallet();
  const washed = coin();
  await buy(A, washed, { washSeller: seller });
  assert.equal(trader.book()[washed], undefined);
  const k = skips('rug-wash')[0];
  assert.ok(k, 'a skip record of kind rug-wash');
  assert.match(k.reason, /^🧯 rug shield: BLOCKED: wash trade: in the same transaction another wallet \(\w{4}…\w{4}\) sold 100% of what the trader "bought"/);
  assert.ok(k.reason.includes(`${seller.slice(0, 4)}…${seller.slice(-4)}`));
  assert.equal(k.rug.verdict, 'blocked');
  assert.equal(k.rug.checks.wash, '100% sold by 1 other wallet');
  assert.ok(alerts.some((a) => /Skipped<\/b> alpha's buy/.test(a) && /rug shield: BLOCKED: wash trade/.test(a)));
  assert.equal(CopyTrader.skipGroup(k.reason), 'rug shield');

  const clean = coin();
  await buy(A, clean);
  assert.ok(trader.book()[clean], 'copied');
  assert.equal(trader.book()[clean].source, A);
  assert.ok(alerts.some((a) => /🧯 Rug shield: PASSED \(wash: none · bag: none · pool: not seen\)/.test(a)));
  assert.equal(trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
});

test('RS2 a top-up on a bag over 10x is not copied; 10x is; with the rug shield off both are copied', async () => {
  const { trader, A, coin, buy, skips } = await setup();
  const big = coin();
  await buy(A, big, { held: 10_100_000 });
  assert.equal(trader.book()[big], undefined);
  assert.match(skips('rug-bag')[0].reason, /hidden bag: the trader already held 10\.1× more of this coin than it is buying now/);
  const ok = coin();
  await buy(A, ok, { held: 10_000_000 });
  assert.ok(trader.book()[ok]);

  const off = await setup({ rugGuard: 0 });
  const w = coin();
  off.jupiter.prices[w] = 1000;
  await off.buy(off.A, w, { washSeller: wallet(), held: 50_000_000 });
  assert.ok(off.trader.book()[w], 'rug shield off: copied as before');
  assert.equal(off.trader.state.skips.length, 0);
});

test('RS3 per-trader limits: the 4th coin from one trader is skipped (others still copied); the SOL limit counts what is open', async () => {
  const { trader, A, B, coin, buy, skips, alerts } = await setup();
  const mints = [coin(), coin(), coin(), coin()];
  for (const m of mints) await buy(A, m);
  assert.deepEqual(mints.map((m) => !!trader.book()[m]), [true, true, true, false]);
  assert.match(skips('rug-exposure')[0].reason, /^rug shield: already 3 open coins from this trader \(your maximum is 3\)$/);
  assert.equal(alerts.filter((a) => /One trader can't fill your book/.test(a) && /\/set tradermax 5/.test(a)).length, 1);
  const other = coin();
  await buy(B, other);
  assert.ok(trader.book()[other], "another trader's buy is copied");

  const sol = await setup({ buySol: 0.4, traderMaxSol: 1 }); // (buys are capped at 0.5 SOL by the hard limit)
  const m3 = [sol.coin(), sol.coin(), sol.coin()];
  for (const m of m3) await sol.buy(sol.A, m);
  assert.deepEqual(m3.map((m) => !!sol.trader.book()[m]), [true, true, false]);
  assert.match(sol.skips('rug-exposure')[0].reason, /0\.80 SOL already open in this trader's coins; 0\.4 more would pass your maximum of 1 SOL/);
});

test('RS4 crash exit + circuit breaker: a coin that falls 97% between two checks is sold, its trader is paused and its other coin sold; other traders untouched', async () => {
  const { trader, jupiter, A, B, coin, buy, alerts } = await setup();
  const [a1, a2, b1] = [coin(), coin(), coin()];
  await buy(A, a1);
  await buy(A, a2);
  await buy(B, b1);
  await trader.checkExits(); // first price check: nothing moved
  assert.equal(Object.keys(trader.book()).length, 3);
  jupiter.prices[a1] = 30; // -97%
  await trader.checkExits();
  assert.equal(trader.book()[a1], undefined, 'the crashed coin is sold');
  assert.equal(trader.book()[a2], undefined, "the trader's other coin is sold too");
  assert.ok(trader.book()[b1], "another trader's coin is kept");
  const sells = trader.state.history.filter((h) => h.side === 'sell');
  assert.match(sells.find((h) => h.mint === a1).reason, /^🧯 rug shield: crash exit \(fell 97% since the last price check; now -97\.0%\)$/);
  assert.match(sells.find((h) => h.mint === a2).reason, /^🧯 rug shield: alpha just had a rug \(/);
  const w = trader.state.wallets[A];
  assert.equal(w.paused, true);
  assert.equal(w.pausedWhy, 'rug');
  assert.match(w.rugWhy, /fell 97% since the last price check/);
  assert.equal(trader.state.wallets[B].paused, undefined);
  assert.equal(alerts.filter((a) => /Rug shield: stopped copying alpha/.test(a)).length, 1, 'told once');
  assert.ok(alerts.some((a) => /Selling its 1 other open coin now/.test(a)));

  // While paused, alpha's buys are not copied; resuming clears the rug pause.
  const next = coin();
  await buy(A, next);
  assert.equal(trader.book()[next], undefined);
  trader.resumeWallet(A);
  assert.equal(w.paused, undefined);
  assert.equal(w.pausedWhy, undefined);
  assert.equal(w.rugWhy, undefined);
  const after = coin();
  await buy(A, after);
  assert.ok(trader.book()[after]);
});

test("RS5 circuit breaker on a copied sell at -70% (crash exit off): the trader is paused and its other coin sold; 'sell the others' off keeps it", async () => {
  const { trader, jupiter, A, coin, buy, sell } = await setup({ crashExitPct: 0 });
  const [a1, a2] = [coin(), coin()];
  await buy(A, a1);
  await buy(A, a2);
  jupiter.prices[a1] = 300; // our sale gets 30% back
  await sell(A, a1);
  assert.equal(trader.book()[a1], undefined);
  assert.equal(trader.state.wallets[A].pausedWhy, 'rug');
  assert.match(trader.state.wallets[A].rugWhy, /closed at -70\.0%/);
  assert.equal(trader.book()[a2], undefined);

  const keep = await setup({ crashExitPct: 0, rugSellOthers: 0 });
  const [k1, k2] = [keep.coin(), keep.coin()];
  await keep.buy(keep.A, k1);
  await keep.buy(keep.A, k2);
  keep.jupiter.prices[k1] = 300;
  await keep.sell(keep.A, k1);
  assert.equal(keep.trader.state.wallets[keep.A].paused, true);
  assert.ok(keep.trader.book()[k2], 'kept: "sell its other coins" is off');
});

test('RS6 a slow slide is not a crash, and a -50% close does not pause (limit -60%)', async () => {
  const { trader, jupiter, A, coin, buy, sell } = await setup();
  const m = coin();
  await buy(A, m);
  for (const p of [700, 490, 343]) {
    jupiter.prices[m] = p; // -30% at each check
    await trader.checkExits();
  }
  assert.ok(trader.book()[m], 'still held: three falls of 30% are the stop-loss\'s job');
  jupiter.prices[m] = 500;
  await trader.checkExits(); // up again
  await sell(A, m); // -50%
  assert.equal(trader.book()[m], undefined);
  assert.equal(trader.state.wallets[A].paused, undefined);
});

test('RS7 sleep: a gap of 3 minutes or more is reported, and open coins are checked at once (a coin that fell 97% meanwhile is sold)', async () => {
  const { trader, jupiter, A, coin, buy, alerts, tick } = await setup();
  const m = coin();
  await buy(A, m);
  await trader.checkExits();
  trader.lastClockAt = trader.now();
  tick(30_000);
  await trader.watchClock();
  assert.equal(trader.sleepGap, null, '30 s: nothing to report');
  tick(8.5 * 3_600_000);
  jupiter.prices[m] = 30;
  await trader.watchClock();
  assert.equal(trader.sleepGap.ms, 8.5 * 3_600_000);
  assert.ok(SLEEP_GAP_MS <= trader.sleepGap.ms);
  assert.ok(alerts.some((a) => /This computer was asleep<\/b> \(or the bot was frozen\) for 8\.5 hours\. Your 1 open coin was not watched meanwhile/.test(a)));
  assert.equal(trader.book()[m], undefined, 'sold by the crash exit right after waking');
});

test('RS8 RugCheck: a "danger" answer blocks; a failed or slow one never does; with the setting off it is not asked', async () => {
  const answers = new Map();
  const asked = [];
  const rc = {
    async summary(mint) {
      asked.push(mint);
      const a = answers.get(mint);
      if (a instanceof Error) throw a;
      return a ?? null;
    },
  };
  const { trader, A, coin, buy, skips } = await setup({}, { rugcheck: rc });
  const bad = coin();
  answers.set(bad, { score_normalised: 90, risks: [{ name: 'Freeze Authority still enabled', level: 'danger' }] });
  await buy(A, bad);
  assert.equal(trader.book()[bad], undefined);
  assert.equal(skips('rug-rugcheck')[0].reason, '🧯 rug shield: BLOCKED: RugCheck: Freeze Authority still enabled');
  const down = coin();
  answers.set(down, new Error('RugCheck is down'));
  await buy(A, down);
  assert.ok(trader.book()[down], 'a failed answer never blocks');
  assert.equal(trader.book()[down].safety.rug.checks.rugcheck, 'unavailable');
  const fine = coin();
  answers.set(fine, { score_normalised: 14, risks: [{ name: 'Low amount of LP Providers', level: 'warn' }] });
  await buy(A, fine);
  assert.ok(trader.book()[fine]);

  const off = await setup({ rugcheck: 0 }, { rugcheck: rc });
  const before = asked.length;
  const m = off.coin();
  await off.buy(off.A, m);
  assert.ok(off.trader.book()[m]);
  assert.equal(asked.length, before, 'not asked');
});

test("RS9 the dashboard's Rug shield card: checks on, what was blocked today by kind, who is paused; the protections line says it", async () => {
  const { trader, jupiter, A, coin, buy } = await setup();
  await buy(A, coin(), { washSeller: wallet() });
  await buy(A, coin(), { held: 50_000_000 });
  const m = coin();
  await buy(A, m);
  jupiter.prices[m] = 30;
  await trader.checkExits();
  const v = rugView({ trader });
  assert.equal(v.on, true);
  assert.deepEqual(v.checks, { wash: 25, topUp: 10, insiderBag: 0, minPool: 0, poolShare: 0, traderMaxOpen: 3, traderMaxSol: 1.5, crashExit: 40, pauseAfterLoss: 60, sellOthers: true, rugcheck: false });
  assert.deepEqual(v.blockedToday, { wash: 1, bag: 1 });
  assert.equal(v.blockedTotal, 2);
  assert.deepEqual(v.paused.map((p) => p.name), ['alpha']);
  assert.deepEqual(v.keepAwake, { wanted: true });
  assert.match(protectionsLine(trader.settings()), /rug shield on/);
  assert.match(protectionsLine({ ...trader.settings(), rugGuard: 0 }), /rug shield OFF/);
});
