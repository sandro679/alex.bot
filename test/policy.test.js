// Step 1: AI permission control (practice only). The backend gate, approvals and hard limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decide, Approvals, APPROVAL_TTL_MS, DEFAULT_HARD_LIMITS, hardLimitsFrom } from '../src/policy.js';
import { createToolbox, TOOL_DEFINITIONS } from '../src/assistant-tools.js';
import { CopyTrader } from '../src/trader.js';
import { loadConfig } from '../src/config.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, tmpDir, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const READ_TOOLS = ['get_overview', 'list_positions', 'get_today', 'get_team', 'list_wallets', 'get_results', 'check_wallet', 'token_info', 'prepare_sell'];

function setup({ defaults = {}, hardLimits } = {}) {
  let clock = Date.parse('2026-12-06T12:00:00Z');
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  const alerts = [];
  const trader = new CopyTrader({
    store: tmpStore(),
    rpc,
    jupiter,
    notify: async (t) => alerts.push(t),
    log: quietLog,
    now: () => clock,
    defaults: { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 50, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, safetyChecks: 1, ...defaults },
    ...(hardLimits ? { hardLimits } : {}),
  });
  const buyOrders = () => jupiter.orders.filter((o) => o.inputMint === 'So11111111111111111111111111111111111111112');
  /** The trader buys a fresh coin for 1 SOL; returns the coin. */
  const traderBuys = async (owner) => {
    const mint = randomAddress();
    jupiter.prices[mint] = 1000;
    const tx = makeTx({ keys: [owner, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, owner, 1_000_000)] });
    await trader.processTx(tx, `sig-${mint.slice(0, 6)}`, [owner], clock);
    return mint;
  };
  return { trader, jupiter, alerts, buyOrders, traderBuys, tick: (ms) => (clock += ms) };
}

test('policy: reading is allowed, every change needs your tap, pausing is at once, anything else is refused', () => {
  for (const t of READ_TOOLS) assert.equal(decide(t, {}).verdict, 'allow', t);
  assert.equal(decide('set_paused', { paused: true }).verdict, 'allow');
  const A = randomAddress();
  const cases = [
    ['set_paused', { paused: false }, { paused: false }, 'Resume copying new buys'],
    ['change_setting', { setting: 'BUY', value: '0.2' }, { setting: 'buy', value: 0.2 }, 'Change "SOL per copied buy" to 0.2'],
    ['set_wallet_size', { wallet: ' king ', sol: 0.3 }, { wallet: 'king', sol: 0.3 }, 'Buy 0.3 SOL per copied buy from king'],
    ['set_wallet_size', { wallet: 'king', sol: 0 }, { wallet: 'king', sol: 0 }, 'Use the normal buy size for king'],
    ['add_wallet', { address: A, name: 'whale' }, { address: A, name: 'whale' }, `Start copying whale (${A})`],
    ['add_wallet', { address: A }, { address: A }, `Start copying ${A}`],
    ['remove_wallet', { wallet: 'king' }, { wallet: 'king' }, 'Stop copying king'],
    ['rename_wallet', { wallet: 'king', name: 'queen' }, { wallet: 'king', name: 'queen' }, 'Rename king to queen'],
  ];
  for (const [name, input, clean, summary] of cases) assert.deepEqual(decide(name, input), { verdict: 'approve', input: clean, summary }, name);
  // Tools that don't exist (including names that look like JavaScript internals) and bad input are refused.
  for (const name of ['go_live', 'set_mode', 'sign', 'send_sol', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '', undefined]) {
    const d = decide(name, {});
    assert.equal(d.verdict, 'refuse', String(name));
    assert.equal(d.safety, true);
  }
  for (const [name, input] of [['set_paused', {}], ['set_paused', { paused: 'false' }], ['change_setting', { setting: 'nope', value: 1 }], ['change_setting', { setting: 'buy', value: 'x' }], ['set_wallet_size', { wallet: 'k', sol: -1 }], ['set_wallet_size', { wallet: '', sol: 1 }], ['add_wallet', { address: 'nope' }], ['remove_wallet', {}], ['rename_wallet', { wallet: 'k' }]]) {
    assert.equal(decide(name, input).verdict, 'refuse', `${name} ${JSON.stringify(input)}`);
  }
  assert.equal(decide('change_setting', null).verdict, 'refuse');
  assert.equal(decide('change_setting', [1, 2]).verdict, 'refuse');
});

test('policy: nothing above a hard limit can even be proposed; exactly at the limit is allowed to ask', () => {
  const hl = hardLimitsFrom({ maxBuySol: 0.4, maxCoinSol: 0.3, maxDailySol: 2 });
  // A buy size is capped by the lower of the per-buy and per-coin limits (here 0.3).
  for (const [setting, over, at] of [['buy', 0.31, 0.3], ['maxcoin', 0.31, 0.3], ['daily', 2.01, 2]]) {
    const r = decide('change_setting', { setting, value: over }, { hardLimits: hl });
    assert.equal(r.verdict, 'refuse', setting);
    assert.equal(r.safety, true);
    assert.match(r.reason, /hard limit .*the AI can't change it/);
    assert.equal(decide('change_setting', { setting, value: at }, { hardLimits: hl }).verdict, 'approve', `${setting} at the limit`);
  }
  assert.equal(decide('set_wallet_size', { wallet: 'k', sol: 0.31 }, { hardLimits: hl }).verdict, 'refuse');
  assert.equal(decide('set_wallet_size', { wallet: 'k', sol: 0.3 }, { hardLimits: hl }).verdict, 'approve');
  // Settings that aren't SOL amounts aren't capped by the hard limits.
  assert.equal(decide('change_setting', { setting: 'maxpos', value: 50 }, { hardLimits: hl }).verdict, 'approve');
});

test('approvals: bound to the cleaned input, once, 10 minutes, declined stays declined, a restart cancels all', () => {
  let now = 1_000_000;
  const ap = new Approvals({ now: () => now });
  const ai = { setting: 'buy', value: 0.2 };
  const d = decide('change_setting', ai);
  const a = ap.create({ tool: 'change_setting', input: d.input, summary: d.summary });
  ai.value = 99; // the AI's own object changing later changes nothing
  d.input.value = 98;
  assert.equal(a.input.value, 0.2);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.input));
  assert.equal(a.expiresAt - a.createdAt, APPROVAL_TTL_MS);
  assert.equal(APPROVAL_TTL_MS, 10 * 60_000);
  now += APPROVAL_TTL_MS; // exactly 10 minutes: still valid
  assert.deepEqual(ap.take(a.id).item.input, { setting: 'buy', value: 0.2 });
  assert.match(ap.take(a.id).error, /already used/);

  const b = ap.create({ tool: 'set_paused', input: { paused: false }, summary: 'Resume' });
  now += APPROVAL_TTL_MS + 1;
  assert.match(ap.take(b.id).error, /expired/);
  assert.match(ap.take(b.id).error, /expired/, 'and stays expired');
  now -= 2 * APPROVAL_TTL_MS; // the computer's clock is set back: an expired approval stays expired
  assert.match(ap.take(b.id).error, /expired/);
  now += 2 * APPROVAL_TTL_MS;

  const c = ap.create({ tool: 'set_paused', input: { paused: false }, summary: 'Resume' });
  ap.decline(c.id);
  assert.match(ap.take(c.id).error, /said no/);
  assert.match(ap.take('nope').error, /unknown or was cancelled by a restart/);
  assert.match(new Approvals().take(a.id).error, /cancelled by a restart/, 'a new start knows no approvals');

  // At most 20 are pending; the oldest are dropped (and can no longer be approved).
  const many = Array.from({ length: 25 }, () => ap.create({ tool: 'set_paused', input: { paused: false }, summary: 'Resume' }));
  assert.equal(ap.pending().length, 20);
  assert.match(ap.take(many[0].id).error, /unknown/);
  assert.ok(ap.take(many[24].id).item);
  assert.notEqual(many[1].id, many[2].id);
});

test('toolbox: an AI change does nothing until approved; the tap re-checks the rules and runs exactly that change', async () => {
  const { trader, tick } = setup();
  const box = createToolbox({ trader });
  assert.deepEqual(Object.keys(box).sort(), ['approve', 'decline', 'definitions', 'run'], 'no way in that skips the policy');
  const before = JSON.stringify(trader.state);
  const acts = [];
  const r = await box.run('change_setting', { setting: 'buy', value: 0.3 }, acts);
  assert.deepEqual(r, { ok: true, nothing_changed_yet: true, waiting_for_user_to_tap_approve: true, change: 'Change "SOL per copied buy" to 0.3', approval_expires_in_minutes: 10 });
  assert.equal(JSON.stringify(trader.state), before, 'state untouched before the tap');
  assert.deepEqual(acts.map((a) => [a.kind, a.label]), [['approve', 'Change "SOL per copied buy" to 0.3']]);
  assert.equal((await box.approve(acts[0].id)).ok, true);
  assert.equal(trader.settings().buySol, 0.3);

  // Expired: nothing changes.
  const late = [];
  await box.run('change_setting', { setting: 'buy', value: 0.4 }, late);
  tick(APPROVAL_TTL_MS + 1);
  assert.match((await box.approve(late[0].id)).error, /expired/);
  assert.equal(trader.settings().buySol, 0.3);

  // Declined: nothing changes, and it can't be approved afterwards.
  const no = [];
  await box.run('set_paused', { paused: true });
  assert.equal(trader.state.paused, true, 'pausing happens at once');
  await box.run('set_paused', { paused: false }, no);
  assert.equal(trader.state.paused, true, 'resuming waits for the tap');
  box.decline(no[0].id);
  assert.match((await box.approve(no[0].id)).error, /said no/);
  assert.equal(trader.state.paused, true);

  // The rules are checked again at the tap: a wallet removed in the meantime can't be resized.
  const A = randomAddress();
  await trader.addWallet(A, 'king');
  const size = [];
  await box.run('set_wallet_size', { wallet: 'king', sol: 0.2 }, size);
  trader.removeWallet(A);
  assert.match((await box.approve(size[0].id)).error, /Not done: No copied wallet/);

  // Above a hard limit: refused at once, no button.
  const over = [];
  const big = await box.run('change_setting', { setting: 'daily', value: 50 }, over);
  assert.equal(big.refused_by_safety_rule, true);
  assert.equal(over.length, 0);
  assert.equal(trader.settings().dailyLimitSol, 5);
});

test('hard limits: every copied buy stays under them, whatever the settings say', async () => {
  // A buy size above the hard limit buys the hard limit (said once an hour).
  {
    const { trader, buyOrders, traderBuys, alerts } = setup({ defaults: { buySol: 3 } });
    const A = randomAddress();
    await trader.addWallet(A, 'a');
    const m = await traderBuys(A);
    assert.ok(trader.book()[m]);
    assert.deepEqual(buyOrders().map((o) => o.amount), [BigInt(0.5 * SOL)]);
    await traderBuys(A);
    assert.equal(alerts.filter((x) => /above the hard limit of 0\.5000 SOL per buy/.test(x)).length, 1);
  }
  // Per-wallet size and smart size are capped too; the per-coin limit caps when it is lower.
  {
    const { trader, buyOrders, traderBuys } = setup({ hardLimits: { maxBuySol: 0.5, maxCoinSol: 0.25, maxDailySol: 10 } });
    const A = randomAddress();
    await trader.addWallet(A, 'a');
    trader.setWalletBuySol(A, 2);
    await traderBuys(A);
    assert.deepEqual(buyOrders().map((o) => o.amount), [BigInt(0.25 * SOL)]);
  }
  // The daily hard limit wins over a higher daily setting; the message says where it is set.
  {
    const { trader, buyOrders, traderBuys, alerts } = setup({ defaults: { buySol: 0.5, dailyLimitSol: 100 }, hardLimits: { maxDailySol: 1 } });
    const A = randomAddress();
    await trader.addWallet(A, 'a');
    await traderBuys(A);
    await traderBuys(A);
    const third = await traderBuys(A);
    assert.equal(buyOrders().length, 2, 'two buys of 0.5 reach the 1 SOL hard limit');
    assert.equal(trader.book()[third], undefined);
    assert.ok(alerts.some((x) => /hard limit per day \(HARD_MAX_DAILY in the \.env file\)/.test(x)));
  }
  // Under the limits nothing changes: the normal buy size and daily setting apply.
  {
    const { trader, buyOrders, traderBuys } = setup();
    const A = randomAddress();
    await trader.addWallet(A, 'a');
    await traderBuys(A);
    assert.deepEqual(buyOrders().map((o) => o.amount), [BigInt(0.1 * SOL)]);
  }
});

test('hard limits: only from .env, checked at start, frozen, and the same defaults when none are given', () => {
  assert.deepEqual(DEFAULT_HARD_LIMITS, { maxBuySol: 0.5, maxCoinSol: 0.5, maxDailySol: 10 });
  const { trader } = setup();
  assert.deepEqual({ ...trader.hardLimits }, DEFAULT_HARD_LIMITS, 'a trader without any given limits still has them');
  assert.ok(Object.isFrozen(trader.hardLimits));
  assert.throws(() => {
    'use strict';
    trader.hardLimits.maxBuySol = 100;
  });
  assert.equal(trader.hardLimits.maxBuySol, 0.5);
  for (const bad of [0, -1, NaN, Infinity, '1']) assert.throws(() => hardLimitsFrom({ maxDailySol: bad }), /positive number/, String(bad));
  const dir = tmpDir();
  fs.writeFileSync(`${dir}/.env`, 'HARD_MAX_BUY=0.2\nHARD_MAX_COIN=0.15\nHARD_MAX_DAILY=3\n');
  assert.deepEqual(hardLimitsFrom(loadConfig({ env: {}, envFile: `${dir}/.env`, root: dir }).hardLimits), { maxBuySol: 0.2, maxCoinSol: 0.15, maxDailySol: 3 });
  fs.writeFileSync(`${dir}/.env`, 'HARD_MAX_BUY=lots\n');
  assert.throws(() => loadConfig({ env: {}, envFile: `${dir}/.env`, root: dir }), /HARD_MAX_BUY in \.env must be a number/);
  // No setting, tool or command name refers to the hard limits: they can't be changed at runtime.
  const src = ['src/config.js', 'src/commands.js', 'src/dashboard.js', 'src/assistant-tools.js'].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!/hardLimits\s*=|hardLimits\.\w+\s*=[^=]|HARD_MAX_\w+:\s*['"]?\w/.test(src), 'nothing assigns the hard limits');
  assert.ok(!TOOL_DEFINITIONS.some((t) => /hard|limit_override|env/i.test(t.name)));
  // The running bot gets the limits from .env (not the defaults by accident).
  assert.match(fs.readFileSync('src/index.js', 'utf8'), /new CopyTrader\(\{[^}]*hardLimits: config\.hardLimits/s);
});

test('Step 1 keeps the live lock: no tool or approval can reach live mode, keys or signing', () => {
  assert.equal(LIVE_LOCK, true);
  assert.ok(!TOOL_DEFINITIONS.some((t) => /live|mode|key|sign|send|withdraw|transfer/i.test(t.name)));
  const policy = fs.readFileSync('src/policy.js', 'utf8');
  assert.ok(!/from '\.\/(wallet|trader|jupiter|rpc|wallet-identity)\.js'/.test(policy), 'the policy imports no trading, wallet or network code');
  // The AI only ever calls toolbox.run(); approving is only reachable from your tap (Telegram or the app).
  const ai = fs.readFileSync('src/ai.js', 'utf8');
  assert.ok(!/\.approve\(|\.decline\(|handlers\[/.test(ai));
  assert.match(ai, /this\.toolbox\.run\(/);
});

test('hard limits hold when buys arrive at the same moment (review H1, H2, M1)', async () => {
  // H1: a buy size above the cap, four buys at once, 1 SOL a day: only 2 × 0.5 SOL.
  {
    const { trader, buyOrders, traderBuys } = setup({ defaults: { buySol: 3, dailyLimitSol: 100 }, hardLimits: { maxDailySol: 1 } });
    const A = randomAddress();
    await trader.addWallet(A, 'a');
    await Promise.all([traderBuys(A), traderBuys(A), traderBuys(A), traderBuys(A)]);
    assert.equal(buyOrders().length, 2);
    assert.ok(trader.daily().spent.practice <= 1 + 1e-9, `spent ${trader.daily().spent.practice}`);
  }
  // H2: two wallets buy the same new coin at the same moment: bought once, one position.
  {
    const { trader, jupiter, buyOrders } = setup({ hardLimits: { maxCoinSol: 0.5 } });
    const A = randomAddress();
    const B = randomAddress();
    await trader.addWallet(A, 'a');
    await trader.addWallet(B, 'b');
    const mint = randomAddress();
    jupiter.prices[mint] = 1000;
    const buyBy = (w, n) => trader.processTx(makeTx({ keys: [w, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, w, 1_000_000)] }), `same-${n}`, [w], Date.now());
    await Promise.all([buyBy(A, 1), buyBy(B, 2)]);
    assert.equal(buyOrders().filter((o) => o.outputMint === mint).length, 1, 'one buy of that coin');
    assert.equal(Number(trader.book()[mint].costSol) <= 0.5 + 1e-9, true);
  }
  // M1: in-flight buys of different sizes count with their own size (0.5 + 0.5 already reserves 1 SOL).
  {
    const { trader, buyOrders, traderBuys } = setup({ defaults: { buySol: 0.1, dailyLimitSol: 100 }, hardLimits: { maxDailySol: 1 } });
    const A = randomAddress();
    const B = randomAddress();
    await trader.addWallet(A, 'a');
    await trader.addWallet(B, 'b');
    trader.setWalletBuySol(A, 0.5);
    await Promise.all([traderBuys(A), traderBuys(A), traderBuys(B)]);
    const spent = buyOrders().reduce((sum, o) => sum + Number(o.amount), 0) / SOL;
    assert.ok(spent <= 1 + 1e-9, `asked to buy ${spent} SOL against a 1 SOL hard limit`);
    assert.equal(trader.reservedBuys.size, 0, 'reservations are released');
  }
});

test('a wallet approval is bound to the wallet address, not its name (review M3); "No" replies say what really happened', async () => {
  const { trader } = setup();
  const box = createToolbox({ trader });
  const A = randomAddress();
  const B = randomAddress();
  await trader.addWallet(A, 'king');
  await trader.addWallet(B, 'other');
  const acts = [];
  await box.run('remove_wallet', { wallet: 'king' }, acts);
  assert.equal(acts[0].label, `Stop copying king (${A})`);
  // Before the tap, the names swap: the tap still removes the wallet shown (A), not the new "king".
  trader.renameWallet(A, 'old-king');
  trader.renameWallet(B, 'king');
  assert.equal((await box.approve(acts[0].id)).ok, true);
  assert.equal(trader.state.wallets[A], undefined, 'the wallet shown was removed');
  assert.ok(trader.state.wallets[B], 'the other wallet now called king is untouched');
  // "No" after the change was made, a second "No", and an unknown approval each say so.
  assert.equal(box.decline(acts[0].id).message, 'This change was already approved and made.');
  const more = [];
  await box.run('set_paused', { paused: false }, more);
  assert.equal(box.decline(more[0].id).message, 'OK, nothing was changed.');
  assert.equal(box.decline(more[0].id).message, 'You already said no. Nothing was changed.');
  assert.match(box.decline('nope').message, /cancelled by a restart/);
});
