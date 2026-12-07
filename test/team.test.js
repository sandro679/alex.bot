// The Team screen (/team in Telegram) and the "two copies of the bot" safety.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { teamStatus, teamText, ago } from '../src/team.js';
import { CopyTrader } from '../src/trader.js';
import { startBot } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { createFakeWorld } from './fakeworld.js';
import { tmpStore, tmpDir, FakeRpc, FakeJupiter, quietLog, randomAddress, waitFor, makeTx, tb } from './helpers.js';

const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1, dailyLossLimitSol: 0 };

function fakeBot({ open = true } = {}) {
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: DEFAULTS });
  const now = Date.now();
  return {
    trader,
    stream: { isOpen: () => open, lastEventAt: now - 120_000 },
    tg: { lastPollOkAt: now - 5_000, lastPollError: null, conflictAt: null },
    watchdog: { downSince: null, lastTickAt: now },
    ai: { label: 'Claude (Anthropic)' },
  };
}
const byId = (team) => Object.fromEntries(team.map((w) => [w.id, w]));

test('team: a healthy bot shows its workers with the right lights', async () => {
  const bot = fakeBot();
  await bot.trader.addWallet(randomAddress(), 'niuniu');
  bot.trader.lastReconcileAt = Date.now() - 60_000;
  const team = byId(teamStatus(bot));
  assert.deepEqual(Object.keys(team), ['watcher', 'copier', 'guard', 'exits', 'missed', 'watchdog', 'reporter', 'telegram', 'ai']);
  assert.equal(team.watcher.status, 'ok');
  assert.match(team.watcher.detail, /Watching 1 wallet live/);
  assert.equal(team.copier.status, 'ok');
  assert.match(team.copier.detail, /practice mode, 0\.1 SOL per buy/);
  assert.equal(team.guard.status, 'ok');
  assert.match(team.guard.detail, /Scam filter on · no chasing over \+15%/);
  assert.equal(team.exits.status, 'off', 'no stop-loss/take-profit/trail set');
  assert.equal(team.missed.status, 'ok');
  assert.match(team.missed.detail, /1 min ago/);
  assert.equal(team.reporter.status, 'ok');
  assert.match(team.reporter.detail, /21:00 \(Asia\/Tbilisi\)/);
  assert.equal(team.telegram.status, 'ok');
  assert.equal(team.ai.status, 'ok');
  const text = teamText(bot);
  assert.match(text, /Your team<\/b>: 8 of 9 working/);
  assert.match(text, /🟢 👀 <b>Watcher<\/b>/);
  assert.match(text, /⚪ 📉 <b>Exit checker<\/b>/);
});

test('team: problems show up as yellow or red', async () => {
  const bot = fakeBot({ open: false });
  bot.trader.state.paused = true;
  bot.trader.state.overrides.safetyChecks = 0;
  bot.trader.state.overrides.maxChasePct = 0;
  bot.trader.state.overrides.trailingStopPct = 30;
  bot.tg = { lastPollOkAt: null, lastPollError: 'Telegram getUpdates: Unauthorized', conflictAt: null };
  bot.watchdog.downSince = Date.now() - 4 * 60_000;
  bot.ai = null;
  const team = byId(teamStatus(bot));
  assert.equal(team.watcher.status, 'error');
  assert.equal(team.copier.status, 'warn');
  assert.match(team.copier.detail, /Paused/);
  assert.equal(team.guard.status, 'off');
  assert.equal(team.exits.status, 'ok');
  assert.match(team.exits.detail, /trailing stop 30%/);
  assert.equal(team.watchdog.status, 'warn');
  assert.match(team.watchdog.detail, /down since 4 min ago/);
  assert.equal(team.telegram.status, 'error');
  assert.match(team.telegram.detail, /Unauthorized/);
  assert.equal(team.ai.status, 'off');
  bot.trader.blockedReason = 'another Alex Bot is running with the same Telegram bot';
  assert.equal(byId(teamStatus(bot)).copier.status, 'error');
  assert.equal(ago(10_000), 'just now');
  assert.equal(ago(3 * 3_600_000), '3 h ago');
});

test('two copies of the bot: buys stop while both run, and start again when one is closed', async () => {
  const world = await createFakeWorld();
  const config = loadConfig({ env: { ...world.env, DATA_DIR: tmpDir(), WALLET_FILE: path.join(tmpDir(), 'w.json') }, envFile: null });
  const bot = await startBot(config, { log: quietLog });
  bot.tg.conflictClearMs = 400;
  try {
    await waitFor(() => world.lastSent(/Bot started/), { what: 'start' });
    const A = randomAddress();
    await bot.trader.addWallet(A, 'a');
    await waitFor(() => [...world.subs.values()].includes(A), { what: 'subscription' });

    world.say('/team');
    await waitFor(() => world.lastSent(/Your team<\/b>/), { what: '/team' });
    assert.match(world.lastSent(/Your team<\/b>/).text, /🟢 📱 <b>Phone \(Telegram\)<\/b>: Connected/);

    world.telegramConflict = true; // a second Alex Bot starts somewhere with the same Telegram bot
    await waitFor(() => world.lastSent(/Another Alex Bot is running/), { what: 'conflict alert' });
    assert.ok(bot.trader.blockedReason);
    const SOL = 1e9;
    const M = randomAddress();
    world.txs.set('C1', makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - 2039280, 51 * SOL, 2039280], postTok: [tb(2, M, A, 1_000_000)] }));
    world.notifyLogs(A, 'C1');
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(bot.trader.book()[M], undefined, 'no buy while two copies run');
    const team = teamStatus(bot);
    assert.equal(team.find((w) => w.id === 'copier').status, 'error');
    assert.equal(team.find((w) => w.id === 'telegram').status, 'error');

    world.telegramConflict = false; // the other copy was closed
    await waitFor(() => world.lastSent(/Only one Alex Bot is running now/), { what: 'conflict over', timeoutMs: 8000 });
    assert.equal(bot.trader.blockedReason, null);
  } finally {
    await bot.stop();
    world.close();
  }
});

test('AI can see the team: get_team returns every worker with its light', async () => {
  const { createToolbox } = await import('../src/assistant-tools.js');
  const bot = fakeBot({ open: false });
  await bot.trader.addWallet(randomAddress(), 'niuniu');
  const box = createToolbox({ trader: bot.trader, stream: bot.stream, getBot: () => bot });
  assert.ok(box.definitions.some((t) => t.name === 'get_team'), 'get_team is offered to the AI');
  const r = await box.run('get_team', {});
  assert.equal(r.total, 9);
  assert.equal(r.workers.length, 9);
  assert.ok(r.working < 9, 'feed down, so not everyone is green');
  const watcher = r.workers.find((w) => w.name.includes('Watcher'));
  assert.notEqual(watcher.light, 'ok');
  assert.match(r.note, /cloud server/);
  const early = createToolbox({ trader: bot.trader, getBot: () => null });
  assert.match((await early.run('get_team', {})).error, /starting up/);
});
