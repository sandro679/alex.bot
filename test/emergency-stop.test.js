// Step 4 (approved 9 Dec): 4e emergency stop and 4a check before a sale retry, at the trader and
// the AI policy. Practice only: no test switches to live mode, signs or executes (tripwire on).
// The app-level boundaries (Telegram, dashboard, restart, backlog) are in emergency-stop-app.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CopyTrader } from '../src/trader.js';
import { Store } from '../src/store.js';
import { decide, Approvals } from '../src/policy.js';
import { createToolbox } from '../src/assistant-tools.js';
import { stopOf, exitDecision, RESUME_OFFER_MS } from '../src/emergency.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpDir, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const T0 = Date.parse('2026-12-09T12:00:00Z');

const solBuyTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, trader, 1_000_000)] });
const sellTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, 1_000_000)], postTok: [] });

async function setup({ stopLossPct = 0, file = null } = {}) {
  let clock = T0;
  const dir = tmpDir();
  const stateFile = file ?? path.join(dir, 'state.json');
  const store = new Store(stateFile, { log: quietLog });
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1 };
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  trader.sellRetryMs = 5;
  const owner = randomAddress();
  if (!trader.state.wallets[owner]) await trader.addWallet(owner, 'tester');
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000; // lamports per raw unit
    return m;
  };
  /** A practice position worth `rate` lamports per raw unit now (1,000,000 units cost 0.1 SOL). */
  const hold = (m, { rate = 100, source = owner } = {}) => {
    jupiter.prices[m] = rate;
    trader.book('practice')[m] = { mint: m, symbol: 'T', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source, openedAt: clock - 60_000, boughtSol: 0.1, buyTx: null };
    return trader.book('practice')[m];
  };
  const sellOrders = (m) => jupiter.orders.filter((o) => o.inputMint === m && o.outputMint === SOL_MINT && o.taker !== undefined).length;
  const sells = (m) => (trader.state.history ?? []).filter((h) => h.side === 'sell' && h.mint === m).length;
  return { trader, store, stateFile, jupiter, rpc, alerts, owner, coin, hold, sellOrders, sells, tick: (ms) => (clock += ms), now: () => clock };
}

/** Make every sale of `mint` fail (a passing Jupiter error), counting the tries. */
function failSales(jupiter, mint) {
  const order = jupiter.order.bind(jupiter);
  const tries = { n: 0 };
  jupiter.order = async (q) => {
    if (q.inputMint === mint && q.outputMint === SOL_MINT) {
      tries.n++;
      throw new Error('Jupiter is busy (test)');
    }
    return order(q);
  };
  return tries;
}

const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// ------------------------------------------------------------------ turning it on, persistence

test('E1: the stop is saved onto the disk before it is reported, and holds after a restart', async () => {
  const a = await setup();
  const r = a.trader.startEmergencyStop({ source: 'test' });
  assert.equal(r.saved, true);
  assert.equal(r.already, false);
  assert.deepEqual(onDisk(a.stateFile).emergencyStop, { at: T0, source: 'test' }, 'on the disk already');
  assert.equal(a.trader.startEmergencyStop({ source: 'again' }).already, true, 'a second stop keeps the first');
  const b = await setup({ file: a.stateFile });
  assert.ok(b.trader.emergencyStop(), 'a new start reads it: still stopped');
  assert.equal(b.trader.emergencyStop().at, T0);
});

test('E2: a damaged stop record counts as an active stop (it can never lift the stop)', () => {
  assert.equal(stopOf({}), null);
  assert.equal(stopOf({ emergencyStop: null }), null);
  for (const bad of ['yes', 1, true, [], {}, { at: 'x' }, { at: null }]) assert.ok(stopOf({ emergencyStop: bad }), `${JSON.stringify(bad)} counts as on`);
});

test('E3: if saving the stop fails, the stop still holds in memory and the save is retried', async () => {
  const s = await setup();
  const saveNow = s.store.saveNow.bind(s.store);
  let later = 0;
  s.store.saveNow = () => {
    throw new Error('disk full (test)');
  };
  const save = s.store.save.bind(s.store);
  s.store.save = () => (later++, save());
  const r = s.trader.startEmergencyStop({ source: 'test' });
  assert.equal(r.saved, false);
  assert.match(r.error, /disk full/);
  assert.ok(s.trader.emergencyStop(), 'holds');
  assert.ok(later >= 1, 'a background save was asked for');
  s.store.saveNow = saveNow;
});

// ------------------------------------------------------------------ what is blocked

test('E4: copy buys are not copied during the stop (no buy order is even asked for)', async () => {
  const s = await setup();
  s.trader.startEmergencyStop({ source: 'test' });
  const m = s.coin();
  await s.trader.processTx(solBuyTx(s.owner, m), 'b1', [s.owner], s.now());
  assert.equal(s.trader.book()[m], undefined);
  assert.equal(s.jupiter.orders.filter((o) => o.outputMint === m).length, 0);
});

test('E5: a stop that starts while a buy is being prepared drops it before anything is bought', async () => {
  const s = await setup();
  const m = s.coin();
  const info = s.rpc.getMintInfo;
  s.rpc.getMintInfo = async (...x) => {
    s.trader.startEmergencyStop({ source: 'test' }); // the stop arrives during the safety check
    return info(...x);
  };
  await s.trader.processTx(solBuyTx(s.owner, m), 'b2', [s.owner], s.now());
  assert.equal(s.trader.book()[m], undefined, 'not bought');
  assert.equal(s.jupiter.orders.filter((o) => o.outputMint === m && o.taker !== undefined).length, 0, 'no buy order with a taker');
});

test('E6: automatic exits do not run during the stop; positions are kept exactly as they are', async () => {
  const s = await setup({ stopLossPct: 20 });
  const m = s.coin();
  const pos = s.hold(m, { rate: 30 }); // worth 0.03 SOL: −70%, past the 20% stop-loss
  const before = JSON.stringify(pos);
  s.trader.startEmergencyStop({ source: 'test' });
  await s.trader.checkExits();
  assert.equal(JSON.stringify(s.trader.book('practice')[m]), before, 'unchanged');
  assert.equal(s.sells(m), 0);
  // the same position without the stop would be sold (the check is real)
  const t = await setup({ stopLossPct: 20 });
  const m2 = t.coin();
  t.hold(m2, { rate: 30 });
  await t.trader.checkExits();
  assert.equal(t.trader.book('practice')[m2], undefined, 'without the stop the stop-loss sells');
});

test('E7: copied sells and missed-sell checks (automatic sells) are refused during the stop', async () => {
  const s = await setup();
  const m = s.coin();
  s.hold(m, { rate: 1000 });
  s.trader.startEmergencyStop({ source: 'test' });
  await s.trader.processTx(sellTx(s.owner, m), 's1', [s.owner], s.now());
  assert.ok(s.trader.book('practice')[m], 'the copied sell did not sell');
  assert.equal(await s.trader.sellPosition('practice', m, 1, 'missed sell (test)', { auto: true, kind: 'missed-sell' }), null);
  assert.ok(s.trader.book('practice')[m]);
  assert.equal(s.sells(m), 0);
});

test('E8: a manual sale (bound to the position) still works during the stop, and is not retried when it fails', async () => {
  const s = await setup();
  const m = s.coin();
  const pos = s.hold(m, { rate: 1000 });
  s.trader.startEmergencyStop({ source: 'test' });
  const ok = await s.trader.sellPosition('practice', m, 1, 'you sold it (test)', { retries: 2, expect: { openedAt: pos.openedAt, buyTx: null } });
  assert.ok(ok, 'sold');
  assert.equal(s.trader.book('practice')[m], undefined);
  const m2 = s.coin();
  const p2 = s.hold(m2, { rate: 1000 });
  const tries = failSales(s.jupiter, m2);
  await s.trader.sellPosition('practice', m2, 1, 'you sold it (test)', { retries: 2, expect: { openedAt: p2.openedAt, buyTx: null } });
  assert.equal(tries.n, 1, 'one try only: no automatic retry during the stop');
  assert.ok(s.alerts.some((a) => /failed and the emergency stop is on, so I didn't try again/.test(a)));
});

test('E9: without the stop the same failing manual sale is retried (the retry rule is real)', async () => {
  const s = await setup();
  const m = s.coin();
  const p = s.hold(m, { rate: 1000 });
  const tries = failSales(s.jupiter, m);
  await s.trader.sellPosition('practice', m, 1, 'you sold it (test)', { retries: 2, expect: { openedAt: p.openedAt, buyTx: null } });
  assert.equal(tries.n, 3);
});

// ------------------------------------------------------------------ 4a: check before a retry

test('4a: a retry does not run when the position was closed, reopened, changed or already sold meanwhile', async () => {
  const cases = {
    closed: (s, m) => delete s.trader.book('practice')[m],
    reopened: (s, m) => (s.trader.book('practice')[m] = { ...s.trader.book('practice')[m], openedAt: s.now() + 5 }),
    amount: (s, m) => (s.trader.book('practice')[m].amount = '400000'),
    sold: (s, m) => s.trader.state.history.push({ side: 'sell', mode: 'practice', mint: m, t: s.now(), symbol: 'T' }),
  };
  const texts = { closed: /already closed/, reopened: /sold and bought again since/, amount: /amount changed since/, sold: /a sale of it was already recorded/ };
  for (const [name, change] of Object.entries(cases)) {
    const s = await setup();
    const m = s.coin();
    const p = s.hold(m, { rate: 1000 });
    const tries = failSales(s.jupiter, m);
    const sleepMs = s.trader.sellRetryMs;
    // change the position during the wait before the retry
    s.trader.sellRetryMs = 30;
    const run = s.trader.sellPosition('practice', m, 1, 'copied sell (test)', { retries: 2, kind: 'copied' });
    await new Promise((r) => setTimeout(r, 10));
    change(s, m);
    await run;
    s.trader.sellRetryMs = sleepMs;
    assert.equal(tries.n, 1, `${name}: not retried`);
    assert.ok(s.alerts.some((a) => texts[name].test(a)), `${name}: says why`);
    void p;
  }
});

test('4a: an unchanged position is retried as before', async () => {
  const s = await setup();
  const m = s.coin();
  s.hold(m, { rate: 1000 });
  const tries = failSales(s.jupiter, m);
  await s.trader.sellPosition('practice', m, 1, 'copied sell (test)', { retries: 2, kind: 'copied' });
  assert.equal(tries.n, 3);
});

// ------------------------------------------------------------------ the AI

test('E10: during the stop the AI may only read: every change and every prepared sale is refused, also at the approval tap', () => {
  for (const name of ['add_wallet', 'remove_wallet', 'set_wallet_size', 'rename_wallet', 'set_paused', 'change_setting', 'prepare_sell']) {
    const d = decide(name, { paused: true, wallet: 'x', address: randomAddress(), setting: 'buy', value: '0.1', mint: randomAddress() }, { emergencyStop: true });
    assert.equal(d.verdict, 'refuse', name);
    assert.equal(d.safety, true);
    assert.match(d.reason, /emergency stop is on/);
  }
  for (const name of ['get_overview', 'list_positions', 'get_results']) assert.equal(decide(name, {}, { emergencyStop: true }).verdict, 'allow', `${name} (reading) still works`);
  assert.equal(decide('set_paused', { paused: false }).verdict, 'approve', 'without the stop: unchanged');
});

test('E11: the stop cancels every pending AI approval; approving one afterwards does nothing', async () => {
  const s = await setup();
  const box = createToolbox({ trader: s.trader, keypair: null, stream: { isOpen: () => true }, commands: null });
  s.trader.setPaused(true);
  const actions = [];
  const r = await box.run('set_paused', { paused: false }, actions);
  assert.equal(r.waiting_for_user_to_tap_approve, true);
  const stop = s.trader.startEmergencyStop({ source: 'test' });
  assert.equal(stop.cancelledApprovals, 1);
  const tap = await box.approve(actions[0].id);
  assert.match(tap.error, /cancelled by the emergency stop/);
  assert.equal(s.trader.state.paused, true, 'nothing changed');
  const prep = await box.run('prepare_sell', { mint: randomAddress() }, []);
  assert.match(prep.error, /emergency stop is on/);
  const a = new Approvals();
  a.create({ tool: 'x', input: {}, summary: 'x' });
  assert.equal(a.cancelAll(), 1);
});

// ------------------------------------------------------------------ resuming

test('E12: resume needs the current offer, once, within 10 minutes; anything else keeps the stop', async () => {
  const s = await setup();
  s.trader.startEmergencyStop({ source: 'test' });
  assert.match(s.trader.resumeFromStop('nothing').error, /not the current one/, 'no offer yet');
  const o1 = s.trader.offerResume();
  const o2 = s.trader.offerResume();
  assert.match(s.trader.resumeFromStop(o1.id).error, /not the current one/, 'an older offer is dead');
  s.tick(RESUME_OFFER_MS + 1);
  assert.match(s.trader.resumeFromStop(o2.id).error, /expired/);
  assert.ok(s.trader.emergencyStop());
  const o3 = s.trader.offerResume();
  assert.deepEqual(s.trader.resumeFromStop(o3.id), { ok: true });
  assert.equal(s.trader.emergencyStop(), null);
  assert.equal(onDisk(s.stateFile).emergencyStop, null, 'saved');
  assert.match(s.trader.resumeFromStop(o3.id).error, /not on/, 'used once');
});

test('E13: the ordinary pause/resume does not lift the stop; a restart does not lift it', async () => {
  const s = await setup();
  s.trader.startEmergencyStop({ source: 'test' });
  s.trader.setPaused(false);
  assert.ok(s.trader.emergencyStop());
  const b = await setup({ file: s.stateFile });
  assert.ok(b.trader.emergencyStop());
  const offer = s.trader.offerResume();
  const c = await setup({ file: s.stateFile });
  assert.match(c.trader.resumeFromStop('guess').error, /not the current one/);
  assert.ok(c.trader.emergencyStop(), 'still on');
  void offer;
});

test('E14: if saving the resume fails, the stop stays on', async () => {
  const s = await setup();
  s.trader.startEmergencyStop({ source: 'test' });
  const o = s.trader.offerResume();
  s.store.saveNow = () => {
    throw new Error('disk full (test)');
  };
  assert.match(s.trader.resumeFromStop(o.id).error, /stays on/);
  assert.ok(s.trader.emergencyStop());
  assert.equal(s.trader.emergencyStop().resumeOffer, undefined, 'the offer is used up');
});

test('E15: the resume summary lists the positions an automatic exit would sell at once', async () => {
  const s = await setup({ stopLossPct: 20 });
  const a = s.coin();
  const b = s.coin();
  s.hold(a).lastValueSol = 0.05; // −50%
  s.hold(b).lastValueSol = 0.1;
  s.trader.startEmergencyStop({ source: 'test' });
  const o = s.trader.offerResume();
  assert.equal(o.held, 2);
  assert.deepEqual(o.due.map((d) => [d.mint, d.kind]), [[a, 'stop-loss']]);
  assert.equal(o.expiresAt - o.stopAt >= 0, true);
});

test('E16: exitDecision is the rule checkExits uses (stop-loss, take-profit, ladder, trailing)', () => {
  const pos = { costSol: 1, peakSol: 2 };
  const arm = { trailArm: 1.2 };
  assert.equal(exitDecision(pos, 0.7, { stopLossPct: 30 }, arm).kind, 'stop-loss');
  assert.equal(exitDecision(pos, 0.71, { stopLossPct: 30 }, arm), null);
  assert.equal(exitDecision(pos, 2, { takeProfitPct: 100 }, arm).kind, 'take-profit');
  assert.equal(exitDecision(pos, 1.5, { ladderPct: 50 }, arm).fraction, 0.5);
  assert.equal(exitDecision({ ...pos, ladderDone: true }, 1.5, { ladderPct: 50 }, arm), null);
  assert.equal(exitDecision(pos, 1.4, { trailingStopPct: 30 }, arm).kind, 'trailing');
  assert.equal(exitDecision(pos, null, { stopLossPct: 30 }, arm), null);
});

test('E17: LIVE_LOCK stays on', () => {
  assert.equal(LIVE_LOCK, true);
});

test('E18 (review H1): a stop that starts during the wait before a retry ends the retries; nothing more is sold', async () => {
  for (const succeeds of [false, true]) {
    const s = await setup();
    const m = s.coin();
    s.hold(m, { rate: 1000 });
    const order = s.jupiter.order.bind(s.jupiter);
    let tries = 0;
    s.jupiter.order = async (q) => {
      if (q.inputMint === m && q.outputMint === SOL_MINT) {
        tries++;
        if (tries === 1 || !succeeds) throw new Error('Jupiter is busy (test)');
      }
      return order(q);
    };
    s.trader.sellRetryMs = 40;
    const run = s.trader.sellPosition('practice', m, 1, 'copied sell (test)', { retries: 2, kind: 'copied' });
    await new Promise((r) => setTimeout(r, 15));
    s.trader.startEmergencyStop({ source: 'test' });
    await run;
    assert.equal(tries, 1, `no retry after the stop (a retry would ${succeeds ? 'succeed' : 'fail'})`);
    assert.ok(s.trader.book('practice')[m], 'still open');
    assert.equal(s.sells(m), 0);
    assert.ok(s.alerts.some((a) => /emergency stop is now on, so I didn't try again/.test(a)));
  }
});

test('E19 (review L5): an automatic sale refused by the stop is reported to the owner once', async () => {
  const s = await setup();
  const m = s.coin();
  s.hold(m, { rate: 1000 });
  s.trader.startEmergencyStop({ source: 'test' });
  await s.trader.processTx(sellTx(s.owner, m), 's1', [s.owner], s.now());
  await s.trader.sellPosition('practice', m, 1, 'missed sell (test)', { auto: true, kind: 'missed-sell' });
  assert.equal(s.alerts.filter((a) => /Emergency stop: I didn't sell .* automatically/.test(a)).length, 1);
});

test('E20 (review M1): a manual dashboard sale needs a confirmation that is single-use, 10 minutes, for this stop and this position', async () => {
  const s = await setup();
  const m = s.coin();
  const p = s.hold(m, { rate: 1000 });
  const where = { mode: 'practice', mint: m, openedAt: p.openedAt };
  assert.equal(s.trader.createManualConfirm(where), null, 'no stop: no confirmation');
  s.trader.startEmergencyStop({ source: 'test' });
  const c = s.trader.createManualConfirm(where);
  assert.match(s.trader.takeManualConfirm(c.id, { ...where, openedAt: p.openedAt + 1 }), /another position/);
  const c2 = s.trader.createManualConfirm(where);
  assert.equal(s.trader.takeManualConfirm(c2.id, where), null, 'valid once');
  assert.match(s.trader.takeManualConfirm(c2.id, where), /unknown or was already used/);
  const c3 = s.trader.createManualConfirm(where);
  s.tick(10 * 60_000 + 1);
  assert.match(s.trader.takeManualConfirm(c3.id, where), /expired/);
  const c4 = s.trader.createManualConfirm(where);
  const o = s.trader.offerResume();
  s.trader.resumeFromStop(o.id);
  s.trader.startEmergencyStop({ source: 'again' });
  assert.match(s.trader.takeManualConfirm(c4.id, where), /another emergency stop/);
});
