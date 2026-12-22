// v4.9.8 rules (21 Dec 2026), all off by default so nothing changes until the owner turns one on:
//   dip         (maxDipPct)       skip a copy when the price is already more than N% below what the trader paid
//   copysells   (copySells)       0 = never copy the traders' sells (only the bot's own exits sell)
//   copysellmin (copySellMinPct)  copy a trader's sell only when it is at least N% of their coins, or their last
//   copysellwait (copySellWaitSec) a trader's sell in the first N s after our buy is carried out when our coin is N s old
//   timestop    (timeStopMin)     after N minutes, sell a coin that is not up timestoppct (timeStopPct) %
//   laddersize  (ladderSellPct)   the % the take-profit ladder sells (50 = half, as before)
// Through the copy engine (CopyTrader with fake Jupiter and RPC, practice mode), the settings table, the
// Telegram /set command and the AI's approval rule. Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CopyTrader, TRAIL_ARM } from '../src/trader.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { SETTINGS, parseSetting, loadConfig } from '../src/config.js';
import { exitDecision, ladderFraction, timeStopDue } from '../src/emergency.js';
import { exitTag, tripView } from '../src/vs.js';
import { startupFacts } from '../src/startup.js';
import { teamStatus } from '../src/team.js';
import { decide } from '../src/policy.js';
import { Commands } from '../src/commands.js';
import { encode } from '../src/base58.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import path from 'node:path';
import { Store } from '../src/store.js';
import { makeTx, tb, randomAddress, tmpStore, tmpDir, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-21T12:00:00Z');
const MIN = 60_000;
const BAG = 1_000_000; // raw tokens the trader buys

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

/** The trader buys BAG raw tokens at `price` lamports each. */
function buyTx(trader, mint, price) {
  const paid = price * BAG;
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - paid - 5000 - RENT, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, mint, trader, BAG)] });
}
/** The trader sells from `before` raw tokens down to `after`, for `got` SOL. */
function sellTx(trader, mint, before, after, got = SOL / 2) {
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10 * SOL + got, 50 * SOL - got - 5000, RENT], preTok: [tb(2, mint, trader, before)], postTok: [tb(2, mint, trader, after)] });
}

async function setup(extra = {}, { store = tmpStore(), A = wallet(), clockAt = T0, jupiter = new FakeJupiter() } = {}) {
  let clock = clockAt;
  const rpc = new FakeRpc();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, crashExitPct: 0, ...extra };
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  if (!trader.state.wallets[A]) await trader.addWallet(A, 'alpha');
  let n = 0;
  const coin = (price = 1000) => {
    const m = randomAddress();
    jupiter.prices[m] = price;
    return m;
  };
  /** The trader buys at `paid` lamports per token; the bot is quoted the coin's current price. */
  const buy = async (mint, paid = jupiter.prices[mint]) => trader.processTx(buyTx(A, mint, paid), `b${++n}`, [A], clock);
  const sell = async (mint, before, after, got) => trader.processTx(sellTx(A, mint, before, after, got), `s${++n}`, [A], clock);
  const price = (mint, p) => (jupiter.prices[mint] = p);
  const sells = (mint) => trader.state.history.filter((h) => h.side === 'sell' && h.mint === mint);
  return { trader, store, rpc, jupiter, alerts, A, coin, buy, sell, price, sells, tick: (ms) => (clock += ms), now: () => clock };
}

test('V1 the six settings: names, keys, ranges, and defaults that change nothing (.env and the app)', () => {
  const want = {
    dip: ['maxDipPct', 'protect', 0, 99],
    copysells: ['copySells', 'sell', 0, 1],
    copysellmin: ['copySellMinPct', 'sell', 0, 100],
    copysellwait: ['copySellWaitSec', 'sell', 0, 3600],
    timestop: ['timeStopMin', 'sell', 0, 10080],
    timestoppct: ['timeStopPct', 'sell', -99, 1000],
    laddersize: ['ladderSellPct', 'sell', 1, 100],
  };
  for (const [name, [key, group, min, max]] of Object.entries(want)) {
    const d = SETTINGS[name];
    assert.ok(d, name);
    assert.deepEqual([d.key, d.group, d.min, d.max], [key, group, min, max], name);
    for (const f of ['label', 'short', 'hint']) assert.ok(typeof d[f] === 'string' && d[f].length > 5, `${name}.${f}`);
  }
  assert.equal(SETTINGS.copysells.toggle, true);
  // Defaults: off (or exactly as before).
  const c = loadConfig({ env: {}, envFile: null });
  assert.deepEqual(
    [c.defaults.maxDipPct, c.defaults.copySells, c.defaults.copySellMinPct, c.defaults.copySellWaitSec, c.defaults.timeStopMin, c.defaults.timeStopPct, c.defaults.ladderSellPct],
    [0, 1, 0, 0, 0, 0, 50],
  );
  const e = loadConfig({ env: { MAX_DIP_PCT: '1', COPY_SELLS: '0', COPY_SELL_MIN_PCT: '50', COPY_SELL_WAIT_SEC: '120', TIME_STOP_MIN: '10', TIME_STOP_PCT: '5', LADDER_SELL_PCT: '70' }, envFile: null });
  assert.deepEqual(
    [e.defaults.maxDipPct, e.defaults.copySells, e.defaults.copySellMinPct, e.defaults.copySellWaitSec, e.defaults.timeStopMin, e.defaults.timeStopPct, e.defaults.ladderSellPct],
    [1, 0, 50, 120, 10, 5, 70],
  );
  assert.ok(parseSetting('copysellwait', '3601').error);
  assert.ok(parseSetting('copysellwait', '1.5').error, 'whole seconds');
  // /set checks.
  assert.equal(parseSetting('dip', '1').value, 1);
  assert.ok(parseSetting('dip', '100').error);
  assert.ok(parseSetting('copysells', '2').error);
  assert.ok(parseSetting('copysells', '0.5').error, 'a toggle is 0 or 1');
  assert.equal(parseSetting('copysells', '0').value, 0);
  assert.equal(parseSetting('timestoppct', '-20').value, -20);
  assert.ok(parseSetting('timestop', '-1').error);
  assert.ok(parseSetting('laddersize', '0').error, 'the ladder always sells something');
  assert.equal(parseSetting('laddersize', '100').value, 100);
});

test('V2 /set, the AI approval rule and the settings screen handle the new settings like the others', async () => {
  const { trader } = await setup();
  const sent = [];
  const tg = { send: async (text) => sent.push(text), edit: async () => {}, editButtons: async () => {} };
  const cmd = new Commands({ trader, tg, keypair: null, rpc: null, stream: null, log: quietLog });
  await cmd.set(['timestop', '10']);
  await cmd.set(['copysells', '0']);
  assert.equal(trader.settings().timeStopMin, 10);
  assert.equal(trader.settings().copySells, 0);
  assert.equal(trader.state.overrides.timeStopMin, 10, 'saved like every override');
  assert.match(sent.join('\n'), /Time stop: sell a coin after this many minutes/);
  await cmd.set(['laddersize', '0']);
  assert.match(sent.at(-1), /must be between 1 and 100/);
  assert.equal(trader.settings().ladderSellPct, undefined, 'a refused value changes nothing');
  const d = decide('change_setting', { setting: 'dip', value: 1 });
  assert.equal(d.verdict, 'approve', 'the AI only prepares the change; your tap makes it');
  assert.deepEqual(d.input, { setting: 'dip', value: 1 });
  assert.equal(decide('change_setting', { setting: 'timestoppct', value: -150 }).verdict, 'refuse');
  const view = cmd.settingsView().text;
  for (const name of ['dip', 'copysells', 'copysellmin', 'copysellwait', 'timestop', 'timestoppct', 'laddersize']) assert.ok(view.includes(SETTINGS[name].label.replace(/'/g, '&#39;')) || view.includes(SETTINGS[name].label), name);
});

test('V3 dip: a copy priced more than the limit below the trader is skipped as "price falling"; a smaller dip and the default are copied', async () => {
  const { trader, coin, buy } = await setup({ maxDipPct: 1 });
  const m1 = coin(970); // they paid 1000, we'd pay 970: -3%
  await buy(m1, 1000);
  assert.equal(trader.book()[m1], undefined, 'skipped');
  const k = trader.state.skips.find((x) => x.mint === m1);
  assert.equal(k.kind, 'price-falling');
  assert.ok(k.gap < -0.025 && k.gap > -0.035, `gap ${k.gap}`);
  assert.match(k.reason, /^the price already fell 3\.\d% below what they paid \(your limit is −1%\)$/);
  assert.equal(CopyTrader.skipGroup(k.reason), 'price falling');
  assert.deepEqual(trader.todayReport().skipReasons, { 'price falling': 1 });

  const m2 = coin(996); // -0.4%: within the limit
  await buy(m2, 1000);
  assert.ok(trader.book()[m2], 'a small dip is copied');

  const off = await setup(); // default 0 = off
  const m3 = off.coin(900); // -10%
  await off.buy(m3, 1000);
  assert.ok(off.trader.book()[m3], 'off by default: copied as before');
  assert.equal(off.trader.state.skips.length, 0);
  assert.equal(trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
});

test('V4 copysells 0: the trader selling never sells our coin; the sell is still recorded for bot vs trader, told once, and our stop-loss sells it', async () => {
  const { trader, coin, buy, sell, price, sells, alerts } = await setup({ copySells: 0, stopLossPct: 35 });
  const m = coin(1000);
  await buy(m);
  const pos = trader.book()[m];
  assert.ok(pos);
  await sell(m, BAG, BAG / 2); // half
  await sell(m, BAG / 2, 0); // the rest
  assert.ok(trader.book()[m], 'still held');
  assert.equal(sells(m).length, 0, 'nothing sold');
  assert.equal(pos.amount, '100000', 'the whole position');
  assert.equal(pos.trader.soldAmount, String(BAG), 'both trader sells recorded');
  assert.equal(pos.trader.out, true);
  const told = alerts.filter((a) => /Not copied/.test(a));
  assert.equal(told.length, 1, 'told once, not on every sell');
  assert.match(told[0], /copysells 0/);
  assert.match(told[0], /own exits/);
  price(m, 600); // -40%
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined, 'the stop-loss sold it');
  assert.match(sells(m)[0].reason, /^stop-loss hit/);
  const trip = trader.state.trips.practice.at(-1);
  assert.equal(trip.track, false, 'the trader is already out');
  const v = tripView(trip);
  assert.equal(v.tag, 'STOP');
  assert.notEqual(v.traderPct, null, "the trader's own result is known");
});

test('V5 copysells 0 with no exit of your own: the notice says the coin stays open', async () => {
  const { trader, coin, buy, sell, alerts } = await setup({ copySells: 0 });
  const m = coin(1000);
  await buy(m);
  await sell(m, BAG, 0);
  assert.ok(trader.book()[m]);
  assert.match(alerts.find((a) => /Not copied/.test(a)), /None of your own exits is on/);
});

test('V6 copysellmin 50: a 20% sell is not copied, a 60% sell is, and the trader emptying the bag always is', async () => {
  const { trader, coin, buy, sell, sells, alerts } = await setup({ copySellMinPct: 50 });
  const m = coin(1000);
  await buy(m);
  const pos = trader.book()[m];
  await sell(m, BAG, 800_000); // 20% of their coins
  assert.equal(sells(m).length, 0, '20% < 50%: not copied');
  assert.equal(pos.trader.soldAmount, '200000', 'still recorded');
  assert.match(alerts.find((a) => /Not copied/.test(a)), /under 50% of their coins \(copysellmin 50\)/);
  await sell(m, 800_000, 320_000); // 60% of what they hold now
  assert.equal(sells(m).length, 1, '60%: copied');
  assert.match(sells(m)[0].reason, /^alpha sold 60%$/);
  assert.equal(trader.book()[m].amount, '40000', 'we sold 60% of ours');
  await sell(m, 320_000, 310_000); // 3%: ignored, no second notice today
  assert.equal(sells(m).length, 1);
  assert.equal(alerts.filter((a) => /Not copied/.test(a)).length, 1);
  await sell(m, 310_000, 0); // the last of their coins (3% of the original bag, 100% of what they hold)
  assert.equal(trader.book()[m], undefined, 'their last sell is always copied');
  assert.match(sells(m).at(-1).reason, /^alpha sold everything$/);
});

test('V7 the missed-sell check: copysells 0 keeps the coin and reads the trader once; copysellmin still copies a missed exit', async () => {
  const s0 = await setup({ copySells: 0, stopLossPct: 35 });
  const m = s0.coin(1000);
  await s0.buy(m);
  s0.tick(2 * MIN);
  let reads = 0;
  const get = s0.rpc.getTokenBalance.bind(s0.rpc);
  s0.rpc.getTokenBalance = async (...a) => (reads++, get(...a));
  await s0.trader.reconcile(); // the trader holds 0 (FakeRpc default)
  assert.ok(s0.trader.book()[m], 'not sold');
  assert.equal(reads, 1);
  const pos = s0.trader.book()[m];
  assert.equal(pos.trader.out, true);
  assert.equal(pos.trader.missed, true);
  assert.equal(s0.alerts.filter((a) => /Not copied/.test(a)).length, 1);
  assert.match(s0.alerts.find((a) => /Not copied/.test(a)), /no longer holds it/);
  s0.tick(3 * MIN);
  await s0.trader.reconcile();
  assert.equal(reads, 1, 'not read again');
  assert.equal(s0.alerts.filter((a) => /Not copied/.test(a)).length, 1, 'no spam');
  s0.price(m, 500);
  await s0.trader.checkExits();
  const v = tripView(s0.trader.state.trips.practice.at(-1));
  assert.equal(v.tag, 'STOP');
  assert.equal(v.verdict, "the bot missed their sell, so their price isn't known");

  const s1 = await setup({ copySellMinPct: 50 });
  const m1 = s1.coin(1000);
  await s1.buy(m1);
  s1.tick(2 * MIN);
  await s1.trader.reconcile();
  assert.equal(s1.trader.book()[m1], undefined, 'a missed exit empties their bag: copied');
  assert.match(s1.sells(m1)[0].reason, /no longer holds it/);
});

test('V8 time stop: after 10 minutes a coin not up 5% is sold; a coin up 6% and a younger coin are kept', async () => {
  const { trader, coin, buy, price, sells, tick } = await setup({ timeStopMin: 10, timeStopPct: 5 });
  const a = coin(1000);
  const b = coin(1000);
  await buy(a);
  await buy(b);
  price(a, 1020); // +2%
  price(b, 1060); // +6%
  tick(9 * MIN);
  await trader.checkExits(); // every other exit is 0: the time stop alone keeps the check running
  assert.equal(sells(a).length, 0, '9 minutes: too early');
  tick(1 * MIN);
  const c = coin(1000);
  await buy(c); // bought now: 0 minutes old
  price(c, 900);
  await trader.checkExits();
  assert.equal(trader.book()[a], undefined, 'sold');
  assert.equal(sells(a)[0].reason, 'time stop: 10 min and not up 5% (now +2.0%)');
  assert.ok(trader.book()[b], '+6%: kept');
  assert.ok(trader.book()[c], 'just bought: kept');
  const trip = trader.state.trips.practice.at(-1);
  assert.equal(trip.kind, 'auto');
  assert.equal(exitTag(trip.reason), 'TIME');
});

test('V9 time stop wording: 0 = "not in profit", a negative % = "down more than"', async () => {
  const z = await setup({ timeStopMin: 5 });
  const m = z.coin(1000);
  await z.buy(m);
  z.price(m, 990);
  z.tick(5 * MIN);
  await z.trader.checkExits();
  assert.equal(z.sells(m)[0].reason, 'time stop: 5 min and not in profit (now -1.0%)');

  const n = await setup({ timeStopMin: 5, timeStopPct: -20 });
  const k = n.coin(1000);
  const j = n.coin(1000);
  await n.buy(k);
  await n.buy(j);
  n.price(k, 900); // -10%: not past -20%
  n.price(j, 700); // -30%
  n.tick(6 * MIN);
  await n.trader.checkExits();
  assert.ok(n.trader.book()[k], '-10%: kept');
  assert.equal(n.sells(j)[0].reason, 'time stop: 5 min and down more than 20% (now -30.0%)');
});

test('V10 exitDecision: time stop needs a time; laddersize sets the ladder share; the resume summary lists a due time stop', async () => {
  const arm = { trailArm: TRAIL_ARM };
  const pos = { costSol: 1, peakSol: 1, openedAt: T0 };
  const s = { timeStopMin: 10, timeStopPct: 0 };
  assert.equal(exitDecision(pos, 0.9, s, arm), null, 'no time given: not checked');
  assert.equal(exitDecision(pos, 0.9, s, { ...arm, now: T0 + 9 * MIN }), null);
  assert.equal(exitDecision(pos, 0.9, s, { ...arm, now: T0 + 10 * MIN }).kind, 'time-stop');
  assert.equal(exitDecision(pos, 1.01, s, { ...arm, now: T0 + 60 * MIN }), null, 'in profit: kept');
  assert.equal(exitDecision(pos, 0.9, { timeStopMin: 0 }, { ...arm, now: T0 + 60 * MIN }), null, 'off');
  assert.equal(exitDecision(pos, 0.5, { ...s, stopLossPct: 30 }, { ...arm, now: T0 + 60 * MIN }).kind, 'stop-loss', 'a stop-loss stays a stop-loss');
  assert.equal(timeStopDue({ costSol: 1 }, 0.5, s, T0), false, 'no open time: off');
  assert.equal(exitDecision(pos, 2, { ladderPct: 50 }, arm).fraction, 0.5, 'default: half');
  assert.equal(exitDecision(pos, 2, { ladderPct: 50, ladderSellPct: 70 }, arm).fraction, 0.7);
  assert.equal(ladderFraction({}), 0.5);
  assert.equal(ladderFraction({ ladderSellPct: 100 }), 1);
  assert.equal(ladderFraction({ ladderSellPct: 0 }), 0.5, 'an impossible value keeps half');

  const { trader, coin, buy, price, tick } = await setup({ timeStopMin: 10 });
  const m = coin(1000);
  await buy(m);
  price(m, 950);
  await trader.samplePrices(); // the last known value
  tick(11 * MIN);
  const sum = trader.resumeSummary();
  assert.equal(sum.held, 1);
  assert.deepEqual(sum.due.map((d) => d.kind), ['time-stop']);
});

test('V11 laddersize 70: the ladder sells 70% once and says so; 50 keeps "sold half"', async () => {
  const { trader, coin, buy, price, sells } = await setup({ ladderPct: 100, ladderSellPct: 70 });
  const m = coin(1000);
  await buy(m);
  price(m, 2100); // +110%
  await trader.checkExits();
  assert.equal(sells(m).length, 1);
  assert.equal(sells(m)[0].reason, 'take-profit ladder: sold 70% at +110.0%');
  const pos = trader.book()[m];
  assert.equal(pos.amount, '30000', '30% left');
  assert.equal(pos.ladderDone, true);
  await trader.checkExits();
  assert.equal(sells(m).length, 1, 'once');

  const h = await setup({ ladderPct: 100 });
  const k = h.coin(1000);
  await h.buy(k);
  h.price(k, 2100);
  await h.trader.checkExits();
  assert.equal(h.sells(k)[0].reason, 'take-profit ladder: sold half at +110.0%');
  assert.equal(h.trader.book()[k].amount, '50000');
});

test('V12 the start-up notice and the Team screen show the time stop and the ladder size; the defaults show nothing new', async () => {
  const data = { positions: { live: { x: {} }, practice: {} } };
  assert.deepEqual(startupFacts({ data, previousMode: 'practice', settings: { ladderPct: 200, ladderSellPct: 70, timeStopMin: 10 } }).liveExits, ['sell 70% at +200%', 'time stop 10 min']);
  assert.deepEqual(startupFacts({ data, previousMode: 'practice', settings: { ladderPct: 200, ladderSellPct: 50 } }).liveExits, ['sell half at +200%']);
  const bot = (trader) => ({ trader, stream: { isOpen: () => true, lastEventAt: Date.now() }, tg: { lastPollOkAt: Date.now(), lastPollError: null, conflictAt: null }, watchdog: { downSince: null, lastTickAt: Date.now() }, ai: { label: 'x' } });
  const on = await setup({ timeStopMin: 10, copySells: 0 });
  const team = Object.fromEntries(teamStatus(bot(on.trader)).map((w) => [w.id, w]));
  assert.equal(team.exits.status, 'ok');
  assert.match(team.exits.detail, /time stop 10 min/);
  assert.match(team.missed.detail, /copysells 0/);
  const off = await setup();
  const t2 = Object.fromEntries(teamStatus(bot(off.trader)).map((w) => [w.id, w]));
  assert.doesNotMatch(t2.exits.detail, /time stop/);
  assert.doesNotMatch(t2.missed.detail, /copysells/);
});

test('V13 with every v4.9.8 setting at its default, a partial trader sell is copied exactly as before', async () => {
  const c = loadConfig({ env: {}, envFile: null }).defaults;
  const { trader, coin, buy, sell, sells, alerts, tick } = await setup({ maxDipPct: c.maxDipPct, copySells: c.copySells, copySellMinPct: c.copySellMinPct, copySellWaitSec: c.copySellWaitSec, timeStopMin: c.timeStopMin, timeStopPct: c.timeStopPct, ladderSellPct: c.ladderSellPct });
  const m = coin(1000);
  await buy(m);
  tick(5_000); // 5 s after our buy: copied at once (copysellwait 0)
  await sell(m, BAG, 800_000);
  assert.equal(sells(m).length, 1);
  assert.match(sells(m)[0].reason, /^alpha sold 20%$/);
  assert.equal(trader.book()[m].pendingCopySell, undefined);
  assert.equal(alerts.filter((a) => /Not copied|⏳/.test(a)).length, 0);
});

test('V14 copysellwait 120: their sell 10 s after our buy waits; it runs at 120 s at the price then, as a copied sell', async () => {
  const { trader, coin, buy, sell, price, sells, alerts, tick } = await setup({ copySellWaitSec: 120 });
  const m = coin(1000);
  await buy(m);
  tick(10_000);
  await sell(m, BAG, 0); // everything
  const pos = trader.book()[m];
  assert.ok(pos, 'not sold yet');
  assert.equal(sells(m).length, 0);
  assert.deepEqual([pos.pendingCopySell.fraction, pos.pendingCopySell.sells, pos.pendingCopySell.at], [1, 1, T0 + 10_000]);
  assert.ok(pos.pendingCopySell.traderSig);
  assert.equal(pos.trader.out, true, 'recorded for bot vs trader at once');
  const told = alerts.filter((a) => /^⏳/.test(a));
  assert.equal(told.length, 1);
  assert.match(told[0], /alpha<\/b> sold all of their coins 10 s after our buy/);
  assert.match(told[0], /copysellwait 120\): I copy it when our coin is 120 s old \(in 110 s\)/);
  tick(109_000); // 119 s old
  await trader.checkExits(); // no other exit is on: the waiting sell alone keeps the check running
  assert.ok(trader.book()[m], '119 s: still waiting');
  tick(1_000); // 120 s
  price(m, 1500); // the price then
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined, 'sold');
  assert.equal(sells(m).length, 1);
  assert.equal(sells(m)[0].reason, 'alpha sold everything (copied after waiting 110 s)');
  assert.ok(sells(m)[0].traderSig, 'linked to their trade');
  assert.ok(Math.abs(sells(m)[0].pnlSol - 0.05) < 1e-9, 'at the price at 120 s (+50%)');
  const trip = trader.state.trips.practice.at(-1);
  assert.equal(trip.kind, 'copied');
  assert.equal(exitTag(trip.reason), 'COPIED');
  assert.equal(alerts.filter((a) => /^⏳/.test(a)).length, 1);
});

test('V15 copysellwait: sells during the wait add up as copying them one by one would (50% + 50% of the rest = 75%)', async () => {
  const { trader, coin, buy, sell, sells, tick } = await setup({ copySellWaitSec: 60 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, BAG / 2);
  tick(5_000);
  await sell(m, BAG / 2, BAG / 4);
  assert.equal(trader.book()[m].pendingCopySell.fraction, 0.75);
  assert.equal(trader.book()[m].pendingCopySell.sells, 2);
  tick(50_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 1, 'one sale');
  assert.equal(sells(m)[0].reason, 'alpha sold 75% (copied after waiting 55 s)');
  assert.equal(trader.book()[m].amount, '25000', 'a quarter left');
  assert.equal(trader.book()[m].pendingCopySell, undefined, 'done');
  // A later sell (after the wait) is copied at once.
  await sell(m, BAG / 4, 0);
  assert.equal(trader.book()[m], undefined);
  assert.match(sells(m).at(-1).reason, /^alpha sold everything$/);
});

test('V16 copysellwait: the stop-loss still sells during the wait, and nothing is sold twice', async () => {
  const { trader, coin, buy, sell, price, sells, tick } = await setup({ copySellWaitSec: 120, stopLossPct: 35 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, BAG / 2);
  assert.ok(trader.book()[m].pendingCopySell);
  tick(25_000);
  price(m, 600); // -40%
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined);
  assert.equal(sells(m).length, 1);
  assert.match(sells(m)[0].reason, /^stop-loss hit/);
  tick(120_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 1, 'the waiting sell went with the position');
});

test('V17 copysellwait: a waiting sell survives a restart and runs after it', async () => {
  const file = path.join(tmpDir(), 'state.json');
  const jupiter = new FakeJupiter();
  const one = await setup({ copySellWaitSec: 120 }, { store: new Store(file, { log: quietLog }), jupiter });
  const m = one.coin(1000);
  await one.buy(m);
  one.tick(10_000);
  await one.sell(m, BAG, 0);
  assert.ok(one.trader.book()[m].pendingCopySell);
  one.store.saveNow();
  one.store.close();
  // The bot starts again 30 s later.
  const two = await setup({ copySellWaitSec: 120 }, { store: new Store(file, { log: quietLog }), A: one.A, clockAt: one.now() + 30_000, jupiter });
  const pos = two.trader.book()[m];
  assert.ok(pos, 'still open after the restart');
  assert.equal(pos.pendingCopySell.fraction, 1, 'the waiting sell was saved');
  await two.trader.checkExits();
  assert.ok(two.trader.book()[m], '40 s old: still waiting');
  two.tick(80_000);
  await two.trader.checkExits();
  assert.equal(two.trader.book()[m], undefined, 'sold at 120 s');
  assert.equal(two.sells(m)[0].reason, 'alpha sold everything (copied after waiting 110 s)');
});

test('V18 copysellwait and the missed-sell check: a young coin waits, then sells as MISSED; the resume summary lists a due waiting sell', async () => {
  const { trader, coin, buy, sells, tick, alerts } = await setup({ copySellWaitSec: 300 });
  const m = coin(1000);
  await buy(m);
  tick(100_000); // 100 s: the missed-sell check looks at it; the trader holds 0
  await trader.reconcile();
  const pos = trader.book()[m];
  assert.ok(pos, 'not sold yet');
  assert.deepEqual([pos.pendingCopySell.fraction, pos.pendingCopySell.missed], [1, true]);
  assert.match(alerts.find((a) => /^⏳/.test(a)), /no longer holds it/);
  tick(100_000);
  await trader.reconcile(); // already waiting: not read or deferred again
  assert.equal(sells(m).length, 0);
  tick(100_000); // 300 s
  assert.deepEqual(trader.resumeSummary().due.map((d) => d.kind), ['waiting copied sell']);
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined);
  assert.equal(sells(m)[0].reason, "alpha no longer holds it (sold while the bot wasn't looking; copied after waiting 200 s)");
  assert.equal(exitTag(sells(m)[0].reason), 'MISSED');
  assert.equal(trader.state.trips.practice.at(-1).kind, 'auto');
});

test('V19 copysellwait: turning copysells off during the wait drops the waiting sell', async () => {
  const { trader, coin, buy, sell, sells, tick } = await setup({ copySellWaitSec: 60, stopLossPct: 50 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, 0);
  assert.ok(trader.book()[m].pendingCopySell);
  trader.state.overrides.copySells = 0;
  tick(60_000);
  await trader.checkExits();
  assert.ok(trader.book()[m], 'kept: only your own exits sell now');
  assert.equal(trader.book()[m].pendingCopySell, undefined);
  assert.equal(sells(m).length, 0);
});

test('V20 copysellwait and the emergency stop: a waiting sell is held during the stop and runs after you resume; a sell seen during the stop is refused as before', async () => {
  const { trader, coin, buy, sell, sells, tick, alerts } = await setup({ copySellWaitSec: 60 });
  const m = coin(1000);
  const k = coin(1000);
  await buy(m);
  await buy(k);
  tick(5_000);
  await sell(m, BAG, 0);
  assert.ok(trader.book()[m].pendingCopySell);
  trader.startEmergencyStop({ source: 'test' });
  await sell(k, BAG, BAG / 2); // during the stop: nothing is queued behind your back
  assert.equal(trader.book()[k].pendingCopySell, undefined);
  assert.ok(alerts.some((a) => /Emergency stop: I didn't sell/.test(a)));
  tick(120_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 0, 'held by the stop');
  assert.equal(trader.book()[m].pendingCopySell.fraction, 1, 'and kept');
  const offer = trader.offerResume();
  assert.deepEqual(offer.due.map((d) => [d.mint, d.kind]), [[m, 'waiting copied sell']], 'you are told before resuming');
  assert.equal(trader.resumeFromStop(offer.id).ok, true);
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined);
  assert.match(sells(m)[0].reason, /^alpha sold everything \(copied after waiting/);
  assert.ok(trader.book()[k], 'the refused half sell is not run later');
});

test('V21 copysellwait while the bot is paused: pausing stops buys only, so the waiting sell still runs', async () => {
  const { trader, coin, buy, sell, sells, tick } = await setup({ copySellWaitSec: 60 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, 0);
  trader.setPaused(true);
  tick(55_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 1);
  assert.equal(trader.book()[m], undefined);
});

test('V22 copysellwait 120 + copysellmin 97: partial sells are never queued, their last sell is, and it sells all of ours', async () => {
  const { trader, coin, buy, sell, sells, tick } = await setup({ copySellWaitSec: 120, copySellMinPct: 97 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, 100_000); // 90%
  assert.equal(trader.book()[m].pendingCopySell, undefined, '90% < 97%: neither copied nor queued');
  tick(5_000);
  await sell(m, 100_000, 1_000); // 99% of what they hold: counts as everything
  assert.equal(trader.book()[m].pendingCopySell.fraction, 1);
  tick(110_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 1);
  assert.equal(sells(m)[0].reason, 'alpha sold everything (copied after waiting 110 s)');
  assert.equal(trader.book()[m], undefined);
  // After the wait, the same rule: a partial sell is ignored, the last one copied at once.
  const k = coin(1000);
  await buy(k);
  tick(200_000);
  await sell(k, BAG, 500_000);
  assert.equal(sells(k).length, 0);
  await sell(k, 500_000, 0);
  assert.equal(sells(k).length, 1);
});

test('V23 copysellwait: a take-profit during the wait closes the coin, and buying it again does not inherit the old waiting sell', async () => {
  const { trader, coin, buy, sell, price, sells, tick } = await setup({ copySellWaitSec: 120, takeProfitPct: 20, rebuyMaxRisePct: 0 });
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, 0);
  price(m, 1300);
  tick(20_000);
  await trader.checkExits();
  assert.match(sells(m)[0].reason, /^take-profit hit/);
  price(m, 1000);
  await buy(m);
  assert.ok(trader.book()[m], 'bought again');
  assert.equal(trader.book()[m].pendingCopySell, undefined);
  tick(130_000);
  await trader.checkExits();
  assert.equal(sells(m).length, 1, 'nothing sold for the old sell');
});

test('V24 copysellwait: a waiting sell that fails is kept, reported once, and tried again after the usual pause', async () => {
  const { trader, coin, buy, sell, sells, tick, jupiter, alerts } = await setup({ copySellWaitSec: 60 });
  trader.sellRetryMs = 1;
  const m = coin(1000);
  await buy(m);
  tick(5_000);
  await sell(m, BAG, 0);
  tick(55_000);
  const order = jupiter.order.bind(jupiter);
  jupiter.order = async () => {
    throw Object.assign(new Error('Jupiter: busy'), { retryable: true });
  };
  await trader.checkExits();
  assert.ok(trader.book()[m].pendingCopySell, 'kept');
  tick(7 * MIN); // past the first pause: fails again, quietly
  await trader.checkExits();
  assert.equal(alerts.filter((a) => /^❌ Sell of/.test(a)).length, 1, 'one failure message, not one per try');
  assert.match(alerts.find((a) => /^❌ Sell of/.test(a)), /keep trying by myself/);
  jupiter.order = order;
  tick(31 * MIN);
  await trader.checkExits();
  assert.equal(trader.book()[m], undefined);
  assert.equal(trader.state.trips.practice.at(-1).kind, 'copied', 'still a copied sell');
});

test('V25 copysellwait never queues a sell on a locked live position: it is refused and reported at once, as before', async () => {
  const { trader, coin, buy, sell, A } = await setup({ copySellWaitSec: 60 });
  const m = coin(1000);
  trader.state.positions.live[m] = { mint: m, amount: '100', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: A, openedAt: T0, buyTx: 'x', decimals: 6 };
  let blocked = 0;
  const orig = trader.blockLiveSale.bind(trader);
  trader.blockLiveSale = async (...a) => (blocked++, orig(...a));
  await sell(m, BAG, 0);
  assert.equal(blocked, 1);
  assert.equal(trader.state.positions.live[m].pendingCopySell, undefined);
});
