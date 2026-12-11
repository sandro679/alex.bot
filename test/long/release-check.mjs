// Release check for v4.8.0 (not part of npm test): a fresh practice install of this copy, and the
// upgrade test v4.7.0 → v4.8.0 → back to v4.7.0 → v4.8.0 again on one data folder. Practice mode and
// fake services on this computer only; every copy runs under the no-live tripwire (v4.7.0's classes
// are armed with armCopy before any of its code runs) and the network guard, each version in its own
// process (test/long/release-child.mjs) that ends when it stops.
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
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApp } from '../../src/app.js';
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
const CHILD = fileURLToPath(new URL('./release-child.mjs', import.meta.url));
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
    await call('/api/setup/finish', {});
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
// Each version runs in its own process (test/long/release-child.mjs) that ends when it stops, as
// quitting the app does: a stopped copy can't act any more (in one process, v4.7.0's stop leaves its
// Telegram request open, and it would still handle the next message: two copies at once).
async function upgradeAndBack() {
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
  let child = null;
  const ask = (what) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no ${what} from the bot copy`)), 20_000);
      const on = (m) => {
        if (m?.[what] === undefined) return;
        clearTimeout(t);
        child.off('message', on);
        resolve(m[what]);
      };
      child.on('message', on);
    });
  const boot = async (appRoot, label) => {
    let stderr = '';
    child = spawn(process.execPath, [CHILD, JSON.stringify({ appRoot, dataDir, walletFile, env: world.env })], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    child.stderr.on('data', (d) => (stderr += d));
    child.exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
    const ready = await Promise.race([ask('ready'), child.exited.then((e) => Promise.reject(new Error(`${label} ended at start: ${JSON.stringify(e)} ${stderr.slice(-800)}`)))]);
    child.stderrText = () => stderr;
    await until(world, /Bot started/, ++started, `${label}: bot started`);
    return ready;
  };
  const report = async () => {
    child.send('report');
    return ask('report');
  };
  // Before each stop, Telegram holds no unconfirmed message: the bot confirms a message by asking for
  // the next ones right after handling it. v4.7.0 keeps that only in memory (R1): stopped within
  // milliseconds of its reply, its last command would reach the next start again, which v4.8.0 plans
  // like a message sent while it was off (Stage D; checked below with a sale waiting at its start).
  const stop = async (label) => {
    await waitFor(() => world.updates.length === 0, { what: `${label}: Telegram has no unconfirmed message`, timeoutMs: 15_000 });
    child.send('stop');
    const e = await child.exited;
    assert.equal(e.code, 0, `${label} did not stop cleanly: ${JSON.stringify(e)} ${child.stderrText().slice(-800)}`);
    child = null;
  };
  const held = (r) => Object.keys(r.practice ?? r.positions?.practice ?? {}).sort();
  let buys = 0;
  let sells = 0;
  try {
    // ---- run 1: v4.7.0 from scratch
    world.say(`/add ${TRADER} fomo king`);
    const r470 = await boot(V470, 'v4.7.0');
    check('the v4.7.0 copy runs in its own process, armed with the tripwire before its code loaded', () => assert.equal(r470.armed, true));
    await until(world, /Now copying <b>fomo king<\/b>/, 1, '/add');
    await waitFor(() => [...world.subs.values()].includes(USDC), { what: 'watching', timeoutMs: 15_000 });
    await traderBuys(world, TRADER, USDC, M[0], ++buys);
    await traderBuys(world, TRADER, USDC, M[1], ++buys);
    await traderSells(world, TRADER, USDC, M[0], ++sells);
    world.say('/set buy 0.2');
    await until(world, /SOL spent per copied buy: <b>0.2<\/b>/, 1, '/set buy');
    const r1 = await report();
    await stop('v4.7.0');
    check('v4.7.0 run: one coin held, one sold, buy size 0.2, practice', () => {
      assert.deepEqual(held(r1), [M[1]]);
      assert.deepEqual(r1.sells, [M[0]]);
      assert.equal(r1.buySol, 0.2);
      assert.equal(r1.mode, 'practice');
      assert.deepEqual(held(onDisk()), [M[1]]);
    });

    // ---- run 2: v4.8.0 on v4.7.0's data. A sale is waiting in Telegram (typed while the bot was off,
    // or v4.7.0's last command that it didn't confirm): v4.8.0 asks again and never sells by itself.
    world.say(`/sell ${M[1]}`);
    await boot(ROOT, 'v4.8.0');
    await until(world, /You sent this sale while I was off, so I haven't sold anything yet/, 1, 'v4.8.0: the waiting sale is asked again');
    const r2 = await report();
    check('upgrade: v4.8.0 keeps the copied wallet, coins, sale, buy size and mode', () => {
      assert.equal(r2.mode, 'practice');
      assert.equal(r2.wallets[TRADER], 'fomo king');
      assert.deepEqual(r2.practice, r1.practice);
      assert.deepEqual(r2.sells, [M[0]]);
      assert.equal(r2.buySol, 0.2);
    });
    check('upgrade: a sale waiting at v4.8.0\'s first start is asked again, not run', () => {
      assert.ok(r2.practice[M[1]], 'the coin is still held');
      assert.equal(count(world, /Copied SELL|SOLD/), sells);
    });
    await traderBuys(world, TRADER, USDC, M[2], ++buys);
    await stop('v4.8.0');
    check('upgrade: v4.8.0 copies a new buy and Trader Intelligence records it under data/ti', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[2]].sort());
      const ti = path.join(dataDir, 'ti');
      const rows = fs.readdirSync(ti).filter((f) => /^ledger-\d{4}-\d{2}\.jsonl$/.test(f)).flatMap((f) => fs.readFileSync(path.join(ti, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
      assert.ok(rows.some((r) => r.k === 'swap' && r.w === TRADER && r.mint === M[2]));
      assert.ok(rows.some((r) => r.k === 'bot' && r.w === TRADER && r.mint === M[2]));
    });
    const s2 = onDisk();

    // ---- run 3: back to v4.7.0 on v4.8.0's data
    await boot(V470, 'back to v4.7.0');
    const r3 = await report();
    check('back: v4.7.0 starts on v4.8.0\'s data and keeps everything, including the coin bought by v4.8.0', () => {
      assert.equal(r3.mode, 'practice');
      assert.equal(r3.wallets[TRADER], 'fomo king');
      assert.deepEqual(held(r3), held(s2));
      for (const m of held(s2)) assert.equal(r3.practice[m].amount, String(s2.positions.practice[m].amount));
      assert.deepEqual(r3.sells, [M[0]]);
      assert.equal(r3.buySol, 0.2);
    });
    await traderSells(world, TRADER, USDC, M[2], ++sells);
    await traderBuys(world, TRADER, USDC, M[3], ++buys);
    await stop('back to v4.7.0');
    check('back: v4.7.0 sells the coin v4.8.0 bought and copies a new buy', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[3]].sort());
    });

    // ---- run 4: v4.8.0 again (upgrading after a rollback)
    await boot(ROOT, 'v4.8.0 again');
    const r4 = await report();
    check('upgrade again: v4.8.0 keeps what v4.7.0 did in the meantime', () => {
      assert.deepEqual(held(r4), [M[1], M[3]].sort());
      assert.deepEqual(r4.sells, [M[0], M[2]]);
      assert.equal(r4.buySol, 0.2);
      assert.equal(r4.mode, 'practice');
    });
    await traderBuys(world, TRADER, USDC, M[4], ++buys);
    await stop('v4.8.0 again');
    check('upgrade again: copies a buy; no command ran twice and nothing was copied twice in four runs', () => {
      assert.deepEqual(held(onDisk()), [M[1], M[3], M[4]].sort());
      assert.equal(count(world, /Now copying <b>fomo king<\/b>/), 1);
      assert.equal(count(world, /SOL spent per copied buy: <b>0.2<\/b>/), 1);
      assert.equal(count(world, /You sent this sale while I was off/), 1);
      assert.equal(count(world, /Copied BUY/), buys);
      assert.equal(count(world, /Copied SELL|SOLD/), sells);
      assert.equal(onDisk().mode, 'practice');
    });
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL');
      await child.exited;
    }
    world.close();
  }
}

const t0 = Date.now();
if (FRESH) await freshInstall();
await upgradeAndBack();
console.log(`DONE ${JSON.stringify({ version: version(ROOT), freshInstall: FRESH, checks: checks.length, tripwireHits: T.hits.length, seconds: Math.round((Date.now() - t0) / 1000) })}`);
process.exit(T.hits.length ? 1 : 0);
