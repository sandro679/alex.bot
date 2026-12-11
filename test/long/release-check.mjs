// Release check for v4.8.0 (not part of npm test): a fresh practice install of this copy, and the
// upgrade test v4.7.0 → v4.8.0 → back to v4.7.0 → v4.8.0 again on one data folder. Practice mode and
// fake services on this computer only; every copy runs under the no-live tripwire (v4.7.0's classes
// are armed with armCopy before any of its code runs) and the network guard.
//
//   node test/run.mjs --script test/long/release-check.mjs --v470 <folder> [--fresh-install]
//
// --v470: a copy of v4.7.0 inside the temp folder (never the installed one), e.g. from the tag:
//   git archive --format=tar --prefix=v470/ v4.7.0 | tar -x -C <temp folder>
// --fresh-install: also installs THIS copy from scratch (setup screen → bot running → a copied buy).
//   This copy must then be a fresh extract of the package inside the temp folder: the setup writes
//   .env, bot-wallet.json and data\ into it.
// Prints CHECK lines and a DONE line; exits 1 on the first failed check.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../../src/app.js';
import * as index480 from '../../src/index.js';
import * as config480 from '../../src/config.js';
import { waitFor, makeTx, tb, randomAddress, tmpDir, quietLog } from '../helpers.js';
import { createFakeWorld, USDC_MINT } from '../fakeworld.js';

const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
if (!T?.armCopy) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs --script ...');
  process.exit(2);
}
if (!/no-network-guard\.mjs/.test(process.env.NODE_OPTIONS ?? '')) {
  console.error('Refusing to run: the network guard is not loaded (run through node test/run.mjs).');
  process.exit(2);
}

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TEMP = fs.realpathSync(os.tmpdir());
const inTemp = (p) => fs.realpathSync(p).toLowerCase().startsWith(TEMP.toLowerCase() + path.sep);
const argv = process.argv.slice(2);
const arg = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
const V470 = arg('--v470') && path.resolve(arg('--v470'));
const FRESH = argv.includes('--fresh-install');
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

if (!V470 || !fs.existsSync(path.join(V470, 'src', 'index.js')) || version(V470) !== '4.7.0') {
  console.error('--v470 must point to a copy of v4.7.0 (its package.json says 4.7.0).');
  process.exit(2);
}
if (!inTemp(V470)) {
  console.error('Refusing: the v4.7.0 copy must be inside the temp folder, never the installed copy.');
  process.exit(2);
}

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const SOL = 1_000_000_000;
const RENT = 2_039_280;
const checks = [];
const check = (name, fn) => {
  fn();
  checks.push(name);
  console.log(`CHECK ok: ${name}`);
};
const count = (world, re) => world.sent.filter((m) => re.test(m.text)).length;
const until = (world, re, n, what) => waitFor(() => count(world, re) >= n, { what, timeoutMs: 15_000 });

// A Fomo-style buy and sell (as in test/e2e.test.js): the trader pays or gets USDC.
const buyTx = (trader, usdc, mint) =>
  makeTx({ keys: [randomAddress(), usdc, randomAddress()], pre: [3 * SOL, RENT, 0], post: [3 * SOL - 5000 - RENT, RENT, RENT], preTok: [tb(1, USDC_MINT, trader, 100_000_000)], postTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)] });
const sellTx = (trader, usdc, mint) =>
  makeTx({ keys: [randomAddress(), usdc, randomAddress()], pre: [3 * SOL, RENT, RENT], post: [3 * SOL - 5000, RENT, RENT], preTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)], postTok: [tb(1, USDC_MINT, trader, 200_000_000), tb(2, mint, trader, 0)] });

let sig = 0;
async function traderBuys(world, trader, usdc, mint, n) {
  const s = `REL${++sig}`;
  world.price = 100;
  world.txs.set(s, buyTx(trader, usdc, mint));
  world.notifyLogs(usdc, s);
  await until(world, /Copied BUY/, n, `copied buy #${n}`);
}
async function traderSells(world, trader, usdc, mint, n) {
  const s = `REL${++sig}`;
  world.price = 300;
  world.txs.set(s, sellTx(trader, usdc, mint));
  world.notifyLogs(usdc, s);
  await until(world, /Copied SELL/, n, `copied sell #${n}`);
  world.price = 100;
}

// ---------------------------------------------------------------- 1. fresh practice install
async function freshInstall() {
  for (const f of ['.env', 'bot-wallet.json', 'data']) assert.ok(!fs.existsSync(path.join(ROOT, f)), `--fresh-install needs a fresh copy, but ${f} is already there`);
  assert.ok(inTemp(ROOT), '--fresh-install needs this copy to be an extract inside the temp folder');
  const world = await createFakeWorld({ token: TOKEN });
  const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL };
  const app = await createApp({ rootDir: ROOT, port: 0, env, log: quietLog, rpcUrlForKey: (key) => `http://${world.base}/rpc?api-key=${key}`, onQuit: () => {} });
  const call = async (p, body) => {
    const r = await fetch(app.url + p.slice(1), { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => null);
    if (r.status !== 200) throw new Error(`${p}: HTTP ${r.status} ${j?.error ?? ''}`);
    return j;
  };
  try {
    let st = await call('/api/state');
    check('fresh install: the setup screen comes first, with the package version', () => {
      assert.equal(st.setupDone, false);
      assert.equal(st.version, version(ROOT));
    });
    await call('/api/setup/telegram', { token: TOKEN });
    world.say('hi');
    await waitFor(async () => (await call('/api/state')).setup.candidate, { what: 'owner candidate', timeoutMs: 15_000 });
    await call('/api/setup/owner', { id: '4242' });
    await call('/api/setup/helius', { key: 'good-helius-key-123' });
    await call('/api/setup/jupiter', { key: 'jup-key-1' });
    await call('/api/setup/finish');
    await until(world, /Bot started/, 1, 'fresh install: bot started');
    st = await call('/api/state');
    check('fresh install: the bot runs in practice mode with the live lock on, and made its own files', () => {
      assert.equal(st.setupDone, true);
      assert.equal(st.mode, 'practice');
      assert.equal(st.safety.liveLock, true);
      for (const f of ['.env', 'bot-wallet.json', path.join('data', 'state.json')]) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
    });
    const trader = randomAddress();
    const usdc = randomAddress();
    world.usdcAccounts.set(trader, [usdc]);
    await call('/api/wallets/add', { address: trader, name: 'fresh trader' });
    await waitFor(() => [...world.subs.values()].includes(usdc), { what: 'subscribed', timeoutMs: 15_000 });
    await traderBuys(world, trader, usdc, randomAddress(), 1);
    const lb = await call('/api/ti/leaderboard', {});
    check('fresh install: a copied practice buy, and Trader Intelligence lists the trader', () => {
      assert.match(world.sent.findLast((m) => /Copied BUY/.test(m.text)).text, /PRACTICE/);
      assert.ok(JSON.stringify(lb).includes(trader));
    });
  } finally {
    await app.stop();
    world.close();
  }
}

// ---------------------------------------------------------------- 2. upgrade and back
async function upgradeAndBack() {
  await T.armCopy(path.join(V470, 'src')); // before any v4.7.0 code runs
  const index470 = await import(pathToFileURL(path.join(V470, 'src', 'index.js')).href);
  const config470 = await import(pathToFileURL(path.join(V470, 'src', 'config.js')).href);
  check('the v4.7.0 copy is armed with the tripwire and is a separate copy', () => {
    assert.ok(T.armed.has(path.join(V470, 'src')));
    assert.notEqual(index470.startBot, index480.startBot);
  });

  const world = await createFakeWorld();
  const dataDir = tmpDir();
  const walletFile = path.join(tmpDir(), 'wallet.json');
  const TRADER = randomAddress();
  const USDC = randomAddress();
  world.usdcAccounts.set(TRADER, [USDC]);
  const M = Array.from({ length: 6 }, () => randomAddress());
  const stateFile = path.join(dataDir, 'state.json');
  const onDisk = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  let started = 0;
  const boot = async (v, label) => {
    const config = v.config.loadConfig({ env: { ...world.env, DATA_DIR: dataDir, WALLET_FILE: walletFile }, envFile: null });
    const bot = await v.index.startBot(config, { log: quietLog });
    await until(world, /Bot started/, ++started, `${label}: bot started`);
    await waitFor(() => [...world.subs.values()].includes(USDC), { what: `${label}: watching the trader`, timeoutMs: 15_000 });
    return bot;
  };
  const v470 = { index: index470, config: config470 };
  const v480 = { index: index480, config: config480 };
  const held = (s) => Object.keys(s.positions?.practice ?? {}).sort();
  const sold = (s, mint) => (s.history ?? []).filter((h) => h.side === 'sell' && h.mint === mint).length;
  let buys = 0;
  let sells = 0;
  let bot = null;
  try {
    // ---- run 1: v4.7.0 from scratch
    world.say(`/add ${TRADER} fomo king`);
    bot = await boot(v470, 'v4.7.0');
    await until(world, /Now copying <b>fomo king<\/b>/, 1, '/add');
    await waitFor(() => [...world.subs.values()].includes(USDC), { what: 'watching', timeoutMs: 15_000 });
    await traderBuys(world, TRADER, USDC, M[0], ++buys);
    await traderBuys(world, TRADER, USDC, M[1], ++buys);
    await traderSells(world, TRADER, USDC, M[0], ++sells);
    world.say('/set buy 0.2');
    await until(world, /SOL spent per copied buy: <b>0.2<\/b>/, 1, '/set buy');
    await bot.stop();
    bot = null;
    const s1 = onDisk();
    const kept = Object.fromEntries(Object.entries(s1.positions.practice).map(([m, p]) => [m, { amount: String(p.amount), costSol: p.costSol }]));
    check('v4.7.0 run: one coin held, one sold, buy size 0.2, practice', () => {
      assert.deepEqual(held(s1), [M[1]]);
      assert.equal(sold(s1, M[0]), 1);
      assert.equal(s1.mode, 'practice');
    });

    // ---- run 2: v4.8.0 on v4.7.0's data
    bot = await boot(v480, 'v4.8.0');
    check('upgrade: v4.8.0 keeps the copied wallet, coins, sale, buy size and mode', () => {
      const t = bot.trader;
      assert.equal(t.state.mode, 'practice');
      assert.equal(t.state.wallets[TRADER]?.name, 'fomo king');
      assert.deepEqual(held(t.state), [M[1]]);
      const p = t.state.positions.practice[M[1]];
      assert.equal(String(p.amount), kept[M[1]].amount);
      assert.equal(p.costSol, kept[M[1]].costSol);
      assert.equal(sold(t.state, M[0]), 1);
      assert.equal(t.settings().buySol, 0.2);
    });
    await traderBuys(world, TRADER, USDC, M[2], ++buys);
    await bot.stop();
    bot = null;
    check('upgrade: v4.8.0 copies a new buy and Trader Intelligence records it under data/ti', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[2]].sort());
      const ti = path.join(dataDir, 'ti');
      const rows = fs.readdirSync(ti).filter((f) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(f)).flatMap((f) => fs.readFileSync(path.join(ti, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      assert.ok(rows.some((r) => r.k === 'swap' && r.w === TRADER && r.mint === M[2]));
      assert.ok(rows.some((r) => r.k === 'bot' && r.w === TRADER && r.mint === M[2]));
    });
    const s2 = onDisk();

    // ---- run 3: back to v4.7.0 on v4.8.0's data
    bot = await boot(v470, 'back to v4.7.0');
    check('back: v4.7.0 starts on v4.8.0\'s data and keeps everything, including the coin bought by v4.8.0', () => {
      const t = bot.trader;
      assert.equal(t.state.mode, 'practice');
      assert.equal(t.state.wallets[TRADER]?.name, 'fomo king');
      assert.deepEqual(held(t.state), held(s2));
      for (const m of held(s2)) assert.equal(String(t.state.positions.practice[m].amount), String(s2.positions.practice[m].amount));
      assert.equal(sold(t.state, M[0]), 1);
      assert.equal(t.settings().buySol, 0.2);
    });
    await traderSells(world, TRADER, USDC, M[2], ++sells);
    await traderBuys(world, TRADER, USDC, M[3], ++buys);
    await bot.stop();
    bot = null;
    check('back: v4.7.0 sells the coin v4.8.0 bought and copies a new buy', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[3]].sort());
      assert.equal(sold(onDisk(), M[2]), 1);
    });

    // ---- run 4: v4.8.0 again (upgrading after a rollback)
    bot = await boot(v480, 'v4.8.0 again');
    check('upgrade again: v4.8.0 keeps what v4.7.0 did in the meantime', () => {
      const t = bot.trader;
      assert.deepEqual(held(t.state), [M[1], M[3]].sort());
      assert.equal(sold(t.state, M[2]), 1);
      assert.equal(t.settings().buySol, 0.2);
      assert.equal(t.state.mode, 'practice');
    });
    await traderBuys(world, TRADER, USDC, M[4], ++buys);
    await bot.stop();
    bot = null;
    check('upgrade again: copies a buy; no command ran twice and nothing was copied twice in four runs', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[3], M[4]].sort());
      assert.equal(count(world, /Now copying <b>fomo king<\/b>/), 1);
      assert.equal(count(world, /SOL spent per copied buy: <b>0.2<\/b>/), 1);
      assert.equal(count(world, /Copied BUY/), buys);
      assert.equal(count(world, /Copied SELL/), sells);
      assert.equal(onDisk().mode, 'practice');
    });
  } finally {
    await bot?.stop();
    world.close();
  }
}

const t0 = Date.now();
if (FRESH) await freshInstall();
await upgradeAndBack();
console.log(`DONE ${JSON.stringify({ version: version(ROOT), freshInstall: FRESH, checks: checks.length, tripwireHits: T.hits.length, seconds: Math.round((Date.now() - t0) / 1000) })}`);
process.exit(T.hits.length ? 1 : 0);
