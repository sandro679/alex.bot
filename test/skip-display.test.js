// Approved 10 Dec: (1) the app's chat shows at most the newest 50 "skipped" lines (display only: the
// bot's skip records and counts are untouched); (2) the evening summary's skip total is exact, also
// past 100 skips in a day (the skip list keeps only its newest 100 entries).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SKIP_LINES_MAX, capSkipLines, isSkipLine, addToChat, CHAT_MAX } from '../src/ui/chat-log.js';
import { CopyTrader } from '../src/trader.js';
import { Store } from '../src/store.js';
import { teamStatus } from '../src/team.js';
import { ROOT } from '../src/config.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
const skipLine = (i) => ({ t: i, type: 'event', skip: true, text: `⏭ Skipped trader's buy of X${i}: reason` });
const other = (i) => ({ t: i, type: 'event', text: `line ${i}` });

test('D1: 200 skipped lines among other entries: the newest 50 stay, every other entry stays, order kept', () => {
  assert.equal(SKIP_LINES_MAX, 50);
  const chat = [];
  for (let i = 0; i < 230; i++) chat.push(i % 23 === 0 ? other(i) : skipLine(i));
  const others = chat.filter((x) => !isSkipLine(x)).map((x) => x.t);
  const skipTs = chat.filter(isSkipLine).map((x) => x.t);
  const removed = capSkipLines(chat);
  assert.equal(removed, skipTs.length - 50);
  assert.deepEqual(chat.filter(isSkipLine).map((x) => x.t), skipTs.slice(-50), 'the newest 50');
  assert.deepEqual(chat.filter((x) => !isSkipLine(x)).map((x) => x.t), others, 'nothing else removed');
  assert.deepEqual(chat.map((x) => x.t), [...chat.map((x) => x.t)].sort((a, b) => a - b), 'order kept');
});

test('D2: lines stored before the flag (text only) count as skipped lines; a trade or message does not', () => {
  assert.equal(isSkipLine({ type: 'event', text: "⏭ Skipped bob's buy of $X: too late" }), true);
  assert.equal(isSkipLine({ type: 'event', text: 'Bot paused' }), false);
  assert.equal(isSkipLine({ type: 'trade', trade: {} }), false);
  assert.equal(isSkipLine({ type: 'ai', text: '⏭ Skipped is a word the AI used' }), false);
  const chat = Array.from({ length: 60 }, (_, i) => ({ t: i, type: 'event', text: `⏭ Skipped x's buy of Y: r${i}` }));
  assert.equal(capSkipLines(chat), 10);
  assert.equal(chat[0].t, 10);
});

test('D3: at or under 50 skipped lines nothing changes', () => {
  const chat = Array.from({ length: 50 }, (_, i) => skipLine(i)).concat([other(99)]);
  const before = JSON.stringify(chat);
  assert.equal(capSkipLines(chat), 0);
  assert.equal(JSON.stringify(chat), before);
});

test('D4: the page uses the cap when it adds skipped lines and when it loads the stored chat; the 150 limit is unchanged', () => {
  assert.equal(CHAT_MAX, 150);
  assert.match(UI, /let chat = loadChat\(store\.get\('alexbot\.chat\.v2', \[\]\)\);\ncapSkipLines\(chat\);/);
  assert.match(UI, /type: 'event', skip: true, text: `⏭ Skipped /);
  assert.match(UI, /if \(capSkipLines\(chat\)\) chatSeq\+\+;/, 'the page redraws when lines were removed');
  // the page works on its own copy of the list: the bot's records are not in it
  const chat = [];
  addToChat(chat, Array.from({ length: 120 }, (_, i) => skipLine(i)));
  capSkipLines(chat);
  assert.equal(chat.length, 50);
});

// ---------------------------------------------------------------- exact daily total

const SOL = 1e9;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-10T12:00:00Z');
const buyTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, trader, 1_000_000)] });

async function setup(extra = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 1, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async () => {}, log: quietLog, defaults, timezone: 'UTC', now: () => clock });
  const owner = randomAddress();
  await trader.addWallet(owner, 'tester');
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000;
    return m;
  };
  return { trader, owner, coin, tick: (ms) => (clock += ms), now: () => clock };
}

test('D5: 250 skips in one day: the summary, /today and the Guard card say 250; the list keeps its newest 100', async () => {
  const { trader, owner, coin, now } = await setup();
  await trader.processTx(buyTx(owner, coin()), 'first', [owner], now()); // fills the one position
  for (let i = 0; i < 250; i++) await trader.processTx(buyTx(owner, coin()), `s${i}`, [owner], now());
  assert.equal(trader.state.skips.length, 100, 'the list cap is unchanged');
  assert.equal(trader.state.stats.practice.skipped, 250);
  const r = trader.todayReport('practice');
  assert.equal(r.skipped, 250, 'exact total, not the 100 in the list');
  assert.deepEqual(r.skipReasons, { other: 250 });
  assert.match(trader.todayText('practice'), /skipped 250 on purpose/);
  const guard = teamStatus({ trader }).find((x) => x.id === 'guard');
  assert.match(guard.detail, /· 250 skipped today$/);
});

test('D6: scam-filter and limit skips are counted in their groups; a skip of the other mode is not counted', async () => {
  const { trader, owner, coin, now } = await setup({ maxOpenPositions: 20 });
  for (let i = 0; i < 120; i++) await trader.skipBuy('practice', owner, { mint: coin() }, `f${i}`, 'scam filter: the creator can still freeze the token');
  await trader.skipBuy('practice', owner, { mint: coin() }, 'c1', "the price is 30% higher than what they paid (your max is 15%)");
  await trader.skipBuy('live', owner, { mint: coin() }, 'l1', 'scam filter: x');
  trader.daily().pnl.practice = -5;
  trader.state.overrides = { ...trader.state.overrides, dailyLossLimitSol: 1 };
  await trader.processTx(buyTx(owner, coin()), 'loss', [owner], now());
  const r = trader.todayReport('practice');
  assert.equal(r.skipped, 122);
  assert.deepEqual(r.skipReasons, { 'scam filter': 120, 'price ran away': 1, other: 1 });
  assert.equal(trader.todayReport('live').skipped, 1);
});

test('D7: a new day starts at 0; the old records stay in the list', async () => {
  const { trader, owner, coin, tick, now } = await setup();
  await trader.processTx(buyTx(owner, coin()), 'first', [owner], now());
  for (let i = 0; i < 5; i++) await trader.processTx(buyTx(owner, coin()), `a${i}`, [owner], now());
  assert.equal(trader.todayReport('practice').skipped, 5);
  tick(24 * 3600_000);
  assert.equal(trader.todayReport('practice').skipped, 0);
  await trader.processTx(buyTx(owner, coin()), 'b0', [owner], now());
  assert.equal(trader.todayReport('practice').skipped, 1);
  assert.equal(trader.state.skips.length, 6);
});

test('D8: a day saved before the counter existed starts from its entries in the list, then counts on', async () => {
  const { trader, owner, coin, now } = await setup();
  trader.daily();
  for (let i = 0; i < 7; i++) trader.state.skips.push({ t: now() - 1000, mode: 'practice', mint: coin(), source: owner, reason: 'scam filter: old' });
  trader.state.skips.push({ t: now() - 2 * 86_400_000, mode: 'practice', mint: coin(), source: owner, reason: 'older day' });
  delete trader.state.daily.skipped;
  assert.equal(trader.todayReport('practice').skipped, 7);
  await trader.processTx(buyTx(owner, coin()), 'first', [owner], now());
  await trader.processTx(buyTx(owner, coin()), 'next', [owner], now());
  const r = trader.todayReport('practice');
  assert.equal(r.skipped, 8);
  assert.deepEqual(r.skipReasons, { 'scam filter': 7, other: 1 });
});

test('D9: a damaged saved counter is rebuilt from the list, never trusted or thrown on', async () => {
  for (const bad of ['x', 7, null, [], { practice: 'x' }, { practice: { count: -3, reasons: {} } }, { practice: { count: 1.5, reasons: {} } }, { practice: { count: 2 } }, { practice: { count: 3, reasons: { other: 'x' } } }, { practice: { count: 3, reasons: [] } }]) {
    const { trader, owner, coin, now } = await setup();
    trader.daily();
    trader.state.skips.push({ t: now(), mode: 'practice', mint: coin(), source: owner, reason: 'r' });
    trader.state.daily.skipped = bad;
    assert.equal(trader.todayReport('practice').skipped, 1, JSON.stringify(bad));
    await trader.processTx(buyTx(owner, coin()), 'first', [owner], now());
    await trader.processTx(buyTx(owner, coin()), 'next', [owner], now());
    const r = trader.todayReport('practice');
    assert.equal(r.skipped, 2, JSON.stringify(bad));
    assert.deepEqual(r.skipReasons, { other: 2 }, JSON.stringify(bad));
    assert.equal(JSON.parse(JSON.stringify(trader.state.daily)).skipped.practice.count, 2, 'survives JSON');
  }
});

test('D10: the counter survives a real save and load (store merge), past the 100-entry list', async () => {
  const { trader, owner, coin, now } = await setup();
  await trader.processTx(buyTx(owner, coin()), 'first', [owner], now());
  for (let i = 0; i < 130; i++) await trader.processTx(buyTx(owner, coin()), `r${i}`, [owner], now());
  trader.store.saveNow();
  const again = new Store(trader.store.file, { log: quietLog });
  const t2 = new CopyTrader({ store: again, rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: trader.defaults ?? {}, timezone: 'UTC', now });
  assert.equal(t2.state.skips.length, 100);
  assert.equal(t2.todayReport('practice').skipped, 130);
});

test('D11: skips added to the list before the day first counts (an upgrade, older code) are not lost', async () => {
  const { trader, owner, coin, now } = await setup();
  for (let i = 0; i < 3; i++) trader.state.skips.push({ t: now(), mode: 'practice', mint: coin(), source: owner, reason: 'scam filter: x' });
  trader.state.daily.date = '2026-12-09'; // yesterday's record: today starts now
  assert.equal(trader.todayReport('practice').skipped, 3);
});

test('display and summary fixes leave the live lock permanently on', () => {
  assert.equal(LIVE_LOCK, true);
});
