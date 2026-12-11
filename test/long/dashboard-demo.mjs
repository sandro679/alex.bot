// A practice-only test copy of the dashboard, for checking every button and tab in a browser (not
// part of npm test). Fake Telegram, RPC and Jupiter on this computer; a fresh data folder in temp;
// the no-live tripwire and the network guard are loaded (run it through test/run.mjs). It sets the
// app up, copies a few wallets and their trades, prints the dashboard address, and stays up.
//
//   node test/run.mjs --script test/long/dashboard-demo.mjs [--minutes 60]
//
// Ends after --minutes (default 60) or on Ctrl+C. Never touches an installed copy or real funds.

import { createApp } from '../../src/app.js';
import { waitFor, makeTx, tb, randomAddress, tmpDir, quietLog } from '../helpers.js';
import { createFakeWorld, USDC_MINT } from '../fakeworld.js';

if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs --script ...');
  process.exit(2);
}
if (!/no-network-guard\.mjs/.test(process.env.NODE_OPTIONS ?? '')) {
  console.error('Refusing to run: the network guard is not loaded (run through node test/run.mjs).');
  process.exit(2);
}

const argv = process.argv.slice(2);
const minutes = Number(argv.includes('--minutes') ? argv[argv.indexOf('--minutes') + 1] : 60) || 60;
const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const SOL = 1_000_000_000;
const RENT = 2_039_280;

const world = await createFakeWorld({ token: TOKEN });
const root = tmpDir();
const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL };
const app = await createApp({ rootDir: root, port: 0, env, log: quietLog, rpcUrlForKey: (key) => `http://${world.base}/rpc?api-key=${key}`, onQuit: () => shutdown('quit from the dashboard') });
const call = async (p, body) => {
  const r = await fetch(app.url + p.slice(1), { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null);
  if (r.status !== 200) throw new Error(`${p}: HTTP ${r.status} ${j?.error ?? ''}`);
  return j;
};
const count = (re) => world.sent.filter((m) => re.test(m.text)).length;

await call('/api/setup/telegram', { token: TOKEN });
world.say('hi');
await waitFor(async () => (await call('/api/state')).setup.candidate, { what: 'owner candidate', timeoutMs: 15_000 });
await call('/api/setup/owner', { id: '4242' });
await call('/api/setup/helius', { key: 'good-helius-key-123' });
await call('/api/setup/jupiter', { key: 'jup-key-1' });
await call('/api/setup/finish', {});
await waitFor(() => count(/Bot started/) >= 1, { what: 'bot started', timeoutMs: 15_000 });
const st = await call('/api/state');
if (st.mode !== 'practice' || st.safety?.liveLock !== true) throw new Error('the demo copy must run in practice mode with the live lock on');

// Three wallets; each buys coins, some sold at a profit, one at a loss, some still held.
const buyTx = (trader, usdc, mint) =>
  makeTx({ keys: [randomAddress(), usdc, randomAddress()], pre: [3 * SOL, RENT, 0], post: [3 * SOL - 5000 - RENT, RENT, RENT], preTok: [tb(1, USDC_MINT, trader, 100_000_000)], postTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)] });
const sellTx = (trader, usdc, mint) =>
  makeTx({ keys: [randomAddress(), usdc, randomAddress()], pre: [3 * SOL, RENT, RENT], post: [3 * SOL - 5000, RENT, RENT], preTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)], postTok: [tb(1, USDC_MINT, trader, 200_000_000), tb(2, mint, trader, 0)] });
let sig = 0;
let buys = 0;
let sells = 0;
async function buy(t, mint) {
  const s = `DEMO${++sig}`;
  world.price = 100;
  world.txs.set(s, buyTx(t.address, t.usdc, mint));
  world.notifyLogs(t.usdc, s);
  await waitFor(() => count(/Copied BUY/) >= buys + 1, { what: 'copied buy', timeoutMs: 15_000 });
  buys++;
}
async function sell(t, mint, price) {
  const s = `DEMO${++sig}`;
  world.price = price;
  world.txs.set(s, sellTx(t.address, t.usdc, mint));
  world.notifyLogs(t.usdc, s);
  await waitFor(() => count(/Copied SELL/) >= sells + 1, { what: 'copied sell', timeoutMs: 15_000 });
  sells++;
  world.price = 100;
}
const traders = ['Sniper Sam', 'Patient Pia', 'Fomo Fred'].map((name) => ({ name, address: randomAddress(), usdc: randomAddress() }));
for (const t of traders) {
  world.usdcAccounts.set(t.address, [t.usdc]);
  await call('/api/wallets/add', { address: t.address, name: t.name });
  await waitFor(() => [...world.subs.values()].includes(t.usdc), { what: `${t.name} subscribed`, timeoutMs: 15_000 });
}
const coins = Array.from({ length: 6 }, () => randomAddress());
await buy(traders[0], coins[0]);
await sell(traders[0], coins[0], 260);
await buy(traders[1], coins[1]);
await sell(traders[1], coins[1], 140);
await buy(traders[2], coins[2]);
await sell(traders[2], coins[2], 55);
// Still held: the fake chain says the traders hold these coins, so the bot keeps its copies open.
for (const [t, m] of [[traders[0], coins[3]], [traders[1], coins[4]], [traders[2], coins[5]]]) {
  world.balances.set(`${t.address}:${m}`, '1000000');
  await buy(t, m);
}
world.price = 120;

console.log(`DEMO ready (practice only, live lock on): ${app.url}`);
console.log(`Data folder: ${root}. Ends in ${minutes} min or on Ctrl+C.`);

let ending = false;
async function shutdown(why) {
  if (ending) return;
  ending = true;
  console.log(`DEMO ending: ${why}`);
  await app.stop().catch(() => {});
  world.close();
  process.exit(0);
}
setTimeout(() => shutdown('time limit'), minutes * 60_000);
process.on('SIGINT', () => shutdown('Ctrl+C'));
