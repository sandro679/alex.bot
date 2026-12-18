// v4.9.6 per-wallet price limit (asked on 18 Dec 2026): NFTBoi's buys were skipped by the 10% "no chasing"
// limit, so one wallet can have its own limit (/chase NAME 50) while every other trader keeps the normal one.
// Through the copy engine (CopyTrader with fake Jupiter and RPC, practice mode), the Telegram commands,
// the app's route and the AI tools. Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { CopyTrader } from '../src/trader.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { ROOT } from '../src/config.js';
import { Commands } from '../src/commands.js';
import { createApp } from '../src/app.js';
import { TOOL_DEFINITIONS, createToolbox } from '../src/assistant-tools.js';
import { decide } from '../src/policy.js';
import { encode } from '../src/base58.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, tmpDir, waitFor, FakeJupiter, FakeRpc, quietLog } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-18T16:00:00Z');

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

/** The trader buys 1,000,000 raw tokens at `price` lamports each. */
function buyTx(trader, mint, price) {
  const paid = price * 1_000_000;
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - paid - 5000 - RENT, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, mint, trader, 1_000_000)] });
}

async function setup(extra = {}, store = tmpStore()) {
  const clock = T0;
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, ...extra };
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  const A = wallet(); // plays NFTBoi
  const B = wallet(); // another trader
  if (!trader.state.wallets[A]) await trader.addWallet(A, 'NFTBoi');
  if (!trader.state.wallets[B]) await trader.addWallet(B, 'bravo');
  let n = 0;
  /** The trader buys at 1000; the price we are quoted is `up` % higher. */
  const buyUp = async (who, up) => {
    const m = randomAddress();
    jupiter.prices[m] = 1000 * (1 + up / 100);
    await trader.processTx(buyTx(who, m, 1000), `b${++n}`, [who], clock);
    return m;
  };
  /** Price-limit skips (they carry the gap; the wallet is in `source`). */
  const skips = () => trader.state.skips.filter((k) => k.gap != null && /higher than what they paid/.test(k.reason));
  return { trader, store, jupiter, alerts, A, B, buyUp, skips };
}

function commands(trader) {
  const sent = [];
  const tg = { send: async (text) => sent.push(text), edit: async () => {}, editButtons: async () => {} };
  return { cmd: new Commands({ trader, tg, keypair: null, rpc: null, stream: null, log: quietLog }), sent };
}

test('WC1 a wallet with its own limit of 50% is copied at +30%; another trader at +30% is still skipped by the normal 10% limit', async () => {
  const { trader, A, B, buyUp, skips } = await setup();
  assert.equal(trader.setWalletChasePct(A, 50), 50);
  const m1 = await buyUp(A, 30);
  assert.ok(trader.book()[m1], 'NFTBoi at +30%: copied (its limit is +50%)');
  const m2 = await buyUp(B, 30);
  assert.equal(trader.book()[m2], undefined, 'bravo at +30%: skipped (normal limit +10%)');
  const s = skips();
  assert.equal(s.length, 1);
  assert.equal(s[0].source, B);
  assert.match(s[0].reason, /\(your limit is \+10%\)$/, 'the normal limit is worded as before');
  const m3 = await buyUp(A, 60);
  assert.equal(trader.book()[m3], undefined, 'NFTBoi at +60%: over its own limit');
  assert.match(skips().at(-1).reason, /\(your limit for NFTBoi is \+50%\)$/);
  assert.equal(trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
});

test('WC2 an own limit can also be stricter than the normal one', async () => {
  const { trader, A, B, buyUp, skips } = await setup({ maxChasePct: 50 });
  trader.setWalletChasePct(A, 5);
  const m1 = await buyUp(A, 8);
  assert.equal(trader.book()[m1], undefined);
  assert.match(skips().at(-1).reason, /your limit for NFTBoi is \+5%/);
  const m2 = await buyUp(B, 8);
  assert.ok(trader.book()[m2], 'bravo uses the normal +50%');
});

test('WC3 0 (or empty) goes back to the normal limit; bad values are refused; the limit is saved with the wallet', async () => {
  const store = tmpStore();
  const { trader, A, B } = await setup({}, store);
  assert.deepEqual(trader.chaseLimitFor(A), { pct: 10, own: false });
  trader.setWalletChasePct(A, '50');
  assert.deepEqual(trader.chaseLimitFor(A), { pct: 50, own: true });
  assert.deepEqual(trader.chaseLimitFor(B), { pct: 10, own: false });
  assert.throws(() => trader.setWalletChasePct(A, -1), /Price limit must be between 1 and 1000%/);
  assert.throws(() => trader.setWalletChasePct(A, 2000), /Price limit must be between 1 and 1000%/);
  assert.throws(() => trader.setWalletChasePct(A, 'abc'), /Price limit must be between 1 and 1000%/);
  assert.throws(() => trader.setWalletChasePct(wallet(), 50), /Not copying that wallet/);
  assert.equal(trader.state.wallets[A].maxChasePct, 50, 'unchanged by the refused values');
  store.save();
  const again = new CopyTrader({ store, rpc: new FakeRpc(), jupiter: new FakeJupiter(), notify: async () => {}, log: quietLog, defaults: { ...trader.defaults }, now: () => T0 });
  assert.deepEqual(again.chaseLimitFor(A), { pct: 50, own: true }, 'kept after a restart');
  assert.equal(trader.setWalletChasePct(A, 0), null);
  assert.equal(trader.state.wallets[A].maxChasePct, undefined);
  trader.setWalletChasePct(A, 50);
  assert.equal(trader.setWalletChasePct(A, ''), null);
  assert.deepEqual(trader.chaseLimitFor(A), { pct: 10, own: false });
});

test('WC4 Telegram: /chase NAME 50 sets it, /wallets shows it, /chase NAME normal goes back; usage and unknown names', async () => {
  const { trader, A } = await setup();
  const { cmd, sent } = commands(trader);
  await cmd.handle('chase', ['NFTBoi', '50']);
  assert.equal(trader.state.wallets[A].maxChasePct, 50);
  assert.equal(sent.at(-1), '✅ <b>NFTBoi</b>: price limit +50%. I skip its buys only when the price is already more than 50% above what it paid. Other traders keep the normal limit (+10%).');
  assert.match(cmd.walletsView().text, /NFTBoi<\/b>.* · price limit \+50%/);
  assert.doesNotMatch(cmd.walletsView().text, /bravo<\/b>[^\n]*price limit/, 'only the wallet with its own limit');
  assert.match(cmd.walletsView().text, /<code>\/chase NAME 50<\/code>/);
  await cmd.handle('chase', ['NFTBoi', 'normal']);
  assert.equal(trader.state.wallets[A].maxChasePct, undefined);
  assert.equal(sent.at(-1), '✅ <b>NFTBoi</b> uses the normal price limit again (+10%).');
  await cmd.handle('chase', ['NFTBoi', '0']);
  assert.equal(sent.at(-1), '✅ <b>NFTBoi</b> uses the normal price limit again (+10%).');
  await cmd.handle('chase', ['NFTBoi']);
  assert.match(sent.at(-1), /^Usage: <code>\/chase NAME 50<\/code>/);
  await cmd.handle('chase', ['nobody', '50']);
  assert.match(sent.at(-1), /^Usage: <code>\/chase NAME 50<\/code>/);
  await cmd.handle('chase', ['NFTBoi', '5000']);
  assert.match(sent.at(-1), /^❌ Price limit must be between 1 and 1000%/);
  assert.equal(cmd.isRerunnable('chase'), true, 'safe to run again after a restart (same result)');
  assert.equal(cmd.groupOf({ cmd: 'chase', args: ['NFTBoi', '50'] }), `wallet-chase:${A}`);
});

test("WC5 the app: the route sets and clears a wallet's limit, and /api/state shows it", async () => {
  const world = await createFakeWorld({ token: '123456789:AAHfakeTokenFakeTokenFakeToken12', ownerId: 4242 });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  try {
    await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
    const t = app.ctx.bot.trader;
    const A = wallet();
    assert.equal((await call(`${app.url}api/wallets/add`, { address: A, name: 'NFTBoi' })).status, 200);
    assert.deepEqual((await call(`${app.url}api/wallets/chase`, { address: A, pct: 50 })).json, { chasePct: 50 });
    assert.equal(t.state.wallets[A].maxChasePct, 50);
    let w = (await call(`${app.url}api/state`)).json.wallets.find((x) => x.address === A);
    assert.equal(w.chasePct, 50);
    assert.equal((await call(`${app.url}api/wallets/chase`, { address: A, pct: 5000 })).status, 400, 'a bad value is refused');
    assert.equal((await call(`${app.url}api/wallets/chase`, { address: wallet(), pct: 50 })).status, 400, 'unknown wallet refused');
    assert.deepEqual((await call(`${app.url}api/wallets/chase`, { address: A, pct: 0 })).json, { chasePct: null });
    w = (await call(`${app.url}api/state`)).json.wallets.find((x) => x.address === A);
    assert.equal(w.chasePct, null);
    assert.equal((await call(`${app.url}api/state`)).json.mode, 'practice');
  } finally {
    await app.stop();
    world.close();
  }
  const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  assert.ok(UI.includes("api('/api/wallets/chase'"), 'the Wallets panel can change a wallet\'s price limit');
});

function call(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || 'null') }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('WC6 the AI chat sees each wallet\'s limit and can change it, only after your tap', async () => {
  assert.ok(TOOL_DEFINITIONS.map((d) => d.name).includes('set_wallet_chase'));
  assert.equal(decide('set_wallet_chase', { wallet: 'NFTBoi', pct: 50 }).verdict, 'approve');
  assert.equal(decide('set_wallet_chase', { wallet: 'NFTBoi', pct: 50 }).summary, 'Price limit +50% for NFTBoi');
  assert.equal(decide('set_wallet_chase', { wallet: 'NFTBoi', pct: 0 }).summary, 'Use the normal price limit for NFTBoi');
  assert.equal(decide('set_wallet_chase', { wallet: 'NFTBoi', pct: -5 }).verdict, 'refuse');
  assert.equal(decide('set_wallet_chase', { wallet: 'NFTBoi', pct: 5000 }).verdict, 'refuse');
  assert.equal(decide('set_wallet_chase', { pct: 50 }).verdict, 'refuse');
  const { trader, A } = await setup();
  const tools = createToolbox({ trader });
  const acts = [];
  const r1 = await tools.run('set_wallet_chase', { wallet: 'NFTBoi', pct: 50 }, acts);
  assert.equal(r1.waiting_for_user_to_tap_approve, true);
  assert.equal(trader.state.wallets[A].maxChasePct, undefined, 'nothing changed before the tap');
  assert.equal(acts[0].label, `Price limit +50% for NFTBoi (${A})`);
  assert.equal((await tools.approve(acts[0].id)).ok, true);
  assert.equal(trader.state.wallets[A].maxChasePct, 50);
  const me = (await tools.run('list_wallets', {})).find((x) => x.name === 'NFTBoi');
  assert.equal(me.price_limit_pct, 50);
  assert.equal(me.own_price_limit, true);
  const other = (await tools.run('list_wallets', {})).find((x) => x.name === 'bravo');
  assert.deepEqual([other.price_limit_pct, other.own_price_limit], [10, false]);
});
