// v4.13.0 morning report (asked on 23 Dec 2026): once a day at the "morning" hour, the 12 hours before it.
// Nothing here reaches the internet or trades.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { SETTINGS, loadConfig, parseSetting } from '../src/config.js';
import { randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const at = (s) => Date.parse(`${s}+04:00`); // Tbilisi time

async function setup(morningHour = 9, store = tmpStore()) {
  const s = { now: at('2026-12-24T08:59:00'), alerts: [], store };
  s.trader = new CopyTrader({ store, rpc: new FakeRpc(), jupiter: new FakeJupiter(), notify: async (t) => s.alerts.push(t), log: quietLog, defaults: { buySol: 0.5, dailyLimitSol: 50, maxOpenPositions: 20, morningHour }, now: () => s.now, summaryHour: 21 });
  s.A = randomAddress();
  s.B = randomAddress();
  await s.trader.addWallet(s.A, 'Dame');
  await s.trader.addWallet(s.B, '<b>Tim');
  s.alerts.length = 0;
  s.sell = (t, source, mint, pnlSol, mode = 'practice') => s.trader.state.history.push({ t: at(t), mode, side: 'sell', mint, sol: 0.5 + pnlSol, pnlSol, source });
  s.buy = (t, source, mint) => s.trader.state.history.push({ t: at(t), mode: 'practice', side: 'buy', mint, sol: 0.5, source });
  return s;
}
function night(s) {
  s.sell('2026-12-23T20:59:00', s.A, 'EVENING', 9); // before 21:00: in the evening summary
  s.buy('2026-12-23T23:00:00', s.A, 'M1');
  s.sell('2026-12-23T23:10:00', s.A, 'M1', 0.2);
  s.sell('2026-12-24T02:00:00', s.A, 'M2', 0.1); // sold in two parts: one coin
  s.sell('2026-12-24T02:05:00', s.A, 'M2', 0.05);
  s.sell('2026-12-24T03:00:00', s.B, 'M3', -0.15);
  s.sell('2026-12-24T03:00:00', s.B, 'LIVE', 7, 'live');
}

test('MR1 the setting: morning, off by default, an hour', () => {
  assert.deepEqual([SETTINGS.morning.key, SETTINGS.morning.group, SETTINGS.morning.max], ['morningHour', 'report', 23]);
  assert.equal(loadConfig({ env: {}, envFile: null }).defaults.morningHour, 0);
  assert.equal(loadConfig({ env: { MORNING_REPORT_HOUR: '9' }, envFile: null }).defaults.morningHour, 9);
  assert.equal(parseSetting('morning', '9').value, 9);
  assert.ok(parseSetting('morning', '24').error);
  assert.ok(parseSetting('morning', '9.5').error);
});

test('MR2 at 9:00, once: the night since 21:00, in the current mode only', async () => {
  const s = await setup();
  night(s);
  await s.trader.maybeSendMorning();
  assert.equal(s.alerts.length, 0, 'not at 8:59');
  s.now = at('2026-12-24T09:00:30');
  await s.trader.maybeSendMorning();
  await s.trader.maybeSendMorning();
  assert.equal(s.alerts.length, 1, 'once');
  const t = s.alerts[0];
  assert.match(t, /Morning report<\/b> · 🧪 PRACTICE/);
  assert.match(t, /From 21:00 to 09:00/);
  assert.match(t, /Total: <b>\+0\.2000 SOL<\/b>/);
  assert.match(t, /Won 2 · lost 1/);
  assert.match(t, /Best trader: <b>Dame<\/b> \(\+0\.3500 SOL\)/);
  assert.match(t, /Worst trader: <b>&lt;b&gt;Tim<\/b> \(-0\.1500 SOL\)/);
  assert.match(t, /Coins bought: 1\nStill open: 0$/);
  s.now = at('2026-12-25T09:00:30');
  await s.trader.maybeSendMorning();
  assert.equal(s.alerts.length, 2, 'again the next day');
  assert.match(s.alerts[1], /A quiet night/);
});

test('MR3 the PC was asleep at 9:00: sent when it is back, less than 6 hours late, still from 21:00', async () => {
  const s = await setup();
  night(s);
  s.now = at('2026-12-24T11:20:00');
  await s.trader.maybeSendMorning();
  assert.match(s.alerts[0], /From 21:00 to 11:20/);
  const late = await setup();
  late.now = at('2026-12-24T15:00:00');
  await late.trader.maybeSendMorning();
  assert.equal(late.alerts.length, 0);
});

test('MR4 off, or a restart after it was sent: nothing', async () => {
  const off = await setup(0);
  off.now = at('2026-12-24T09:00:30');
  await off.trader.maybeSendMorning();
  off.now = at('2026-12-24T00:00:30');
  await off.trader.maybeSendMorning();
  assert.equal(off.alerts.length, 0);
  const s = await setup();
  s.now = at('2026-12-24T09:00:30');
  await s.trader.maybeSendMorning();
  const again = await setup(9, s.store);
  again.now = at('2026-12-24T09:05:00');
  await again.trader.maybeSendMorning();
  assert.equal(again.alerts.length, 0);
});

test('MR5 only buys, or one trader; and the evening summary is still its own message', async () => {
  const s = await setup();
  s.buy('2026-12-24T01:00:00', s.A, 'M1');
  s.now = at('2026-12-24T09:00:00');
  assert.match(s.trader.nightText(at('2026-12-23T21:00:00')), /No coin was sold\.\nCoins bought: 1/);
  s.sell('2026-12-24T02:00:00', s.A, 'M1', -0.1);
  const t = s.trader.nightText(at('2026-12-23T21:00:00'));
  assert.match(t, /Won 0 · lost 1/);
  assert.match(t, /Only trader: <b>Dame<\/b> \(-0\.1000 SOL\)/);
  assert.doesNotMatch(t, /Best|Worst/);
  await s.trader.maybeSendMorning();
  s.now = at('2026-12-24T21:00:10');
  await s.trader.maybeSendSummary();
  await s.trader.maybeSendMorning();
  assert.equal(s.alerts.length, 2);
  assert.match(s.alerts[1], /🌙 Today/);
});
