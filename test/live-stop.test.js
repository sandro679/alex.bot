// v4.12.0 live stop-loss (asked on 23 Dec 2026). KOLLECT: the price fell from -28% to -56% between two
// 20-second price checks, so the stop-loss at -35% and the crash exit only acted at -57.6%. The launch
// curve's own account now tells the bot about every trade of an open coin; a fall past the stop-loss or the
// crash exit is checked at once. Take-profit stays on the 20-second check (faster was worse in the replay).
// Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CopyTrader } from '../src/trader.js';
import { WalletStream } from '../src/stream.js';
import { SETTINGS, loadConfig, parseSetting } from '../src/config.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { curveAddress, readCurve, curveValueSol, PUMP_PROGRAM } from '../src/curve-price.js';
import { encode } from '../src/base58.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog, http, attachWebSocketServer, listen, waitFor } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const BAG = 1_000_000;
const T0 = Date.parse('2026-12-23T12:00:00Z');
const KOLLECT = '4nK9bF56zK214AkGshZxXZapKEUJ7Z7HdJLTMZTTpump';

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}
function curveData(price, { complete = 0 } = {}) {
  const b = Buffer.alloc(206);
  b.writeBigUInt64LE(10n ** 12n, 8); // virtual tokens
  b.writeBigUInt64LE(BigInt(Math.round(price)) * 10n ** 12n, 16); // virtual SOL (lamports)
  b[48] = complete;
  return b.toString('base64');
}
const buyTx = (A, m, price) => makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - price * BAG - 5000 - RENT, 500 * SOL + price * BAG, RENT], preTok: [], postTok: [tb(2, m, A, BAG)] });
const sellTx = (A, m) => makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10 * SOL + SOL / 2, 50 * SOL - SOL / 2 - 5000, RENT], preTok: [tb(2, m, A, BAG)], postTok: [tb(2, m, A, 0)] });

async function setup(extra = {}, { mint = `${randomAddress().slice(0, 40)}pump` } = {}) {
  let clock = T0;
  const alerts = [];
  const jupiter = new FakeJupiter();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 35, takeProfitPct: 20, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, crashExitPct: 40, liveStop: 1, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  trader.liveRetryMs = 1;
  const A = wallet();
  await trader.addWallet(A, 'alpha');
  jupiter.prices[mint] = 1000;
  await trader.processTx(buyTx(A, mint, 1000), 'b1', [A], clock);
  assert.ok(trader.book()[mint], 'copied');
  const quotes = () => jupiter.orders.filter((o) => o.inputMint === mint).length;
  const curve = (price, o) => trader.onCurve(curveAddress(mint), curveData(price, o));
  const sells = () => trader.state.history.filter((h) => h.side === 'sell' && h.mint === mint);
  return { trader, jupiter, A, mint, alerts, quotes, curve, sells, price: (p) => (jupiter.prices[mint] = p), tick: (ms) => (clock += ms) };
}

test('LS1 the launch curve: address of a real coin, reading its account, and what our coins would sell for', () => {
  assert.equal(PUMP_PROGRAM, '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
  assert.equal(curveAddress(KOLLECT), '2V8zVgkzDmVDLYAn5zEjeFKwsdRBREkMq9uKCDpgG4ww'); // seen on-chain
  assert.equal(curveAddress('not an address'), null);
  assert.deepEqual(readCurve(curveData(1000)), { sol: 1e15, tokens: 1e12 });
  assert.equal(readCurve(curveData(1000, { complete: 1 })), null, 'moved to a pool: the curve has no price any more');
  assert.equal(readCurve(''), null);
  assert.equal(readCurve('AAAA'), null);
  assert.equal(readCurve(Buffer.alloc(206).toString('base64')), null, 'empty curve');
  // 100,000 tokens at 1000 lamports: 0.1 SOL less the 1.25% fee (the curve is deep here: no price impact)
  assert.ok(Math.abs(curveValueSol({ sol: 1e15, tokens: 1e12 }, 100_000) - 0.09875) < 1e-6);
  // selling half of what the curve holds moves the price
  assert.ok(Math.abs(curveValueSol({ sol: 30e9, tokens: 1e12 }, 1e12) - 15 * 0.9875) < 1e-9);
});

test('LS2 the setting: livestop, off by default, an on/off switch in Selling', () => {
  const d = SETTINGS.livestop;
  assert.deepEqual([d.key, d.group, d.min, d.max, d.toggle], ['liveStop', 'sell', 0, 1, true]);
  assert.equal(loadConfig({ env: {}, envFile: null }).defaults.liveStop, 0);
  assert.equal(loadConfig({ env: { LIVE_STOP: '1' }, envFile: null }).defaults.liveStop, 1);
  assert.equal(parseSetting('livestop', '1').value, 1);
  assert.ok(parseSetting('livestop', '2').error);
});

test('LS3 KOLLECT: the trader sold and copysellwait holds us; a fall past -35% sells at once, not at the next 20-second check', async () => {
  const s = await setup({ copySellWaitSec: 120 });
  s.tick(17_000);
  await s.trader.processTx(sellTx(s.A, s.mint), 's1', [s.A], T0 + 17_000);
  assert.ok(s.trader.book()[s.mint].pendingCopySell, 'the copied sell waits, as set');
  s.price(720); // -28%: the last 20-second check
  await s.trader.checkExits();
  assert.ok(s.trader.book()[s.mint]);
  s.price(630); // -37%: seen by the live price only
  await s.curve(630);
  assert.equal(s.trader.book()[s.mint], undefined, 'sold');
  assert.match(s.sells()[0].reason, /^stop-loss hit \([−-]37\.0%\), live price$/);
  assert.equal(s.trader.state.wallets[s.A].paused ?? false, false, 'a stop-loss is not a rug: the trader is not paused');
});

test('LS4 a rug (−97% at once) is still a crash exit and still pauses the trader', async () => {
  const s = await setup();
  s.price(30);
  await s.curve(30);
  assert.match(s.sells()[0].reason, /^🧯 rug shield: crash exit \(fell 97% since the last price check/);
  assert.equal(s.trader.state.wallets[s.A].pausedWhy, 'rug');
});

test('LS5 the curve only gives the alarm: without a Jupiter price past the limit nothing is sold, and tries are limited', async () => {
  const s = await setup();
  const before = s.quotes();
  const kept = s.trader.book()[s.mint].lastValueSol;
  await s.curve(600); // the curve says -40%, Jupiter still says 0%
  assert.ok(s.trader.book()[s.mint], 'kept');
  assert.equal(s.quotes() - before, 4, 'asked 4 times');
  await s.curve(599);
  await s.curve(598);
  assert.equal(s.quotes() - before, 4, 'then not again for 5 seconds');
  assert.equal(s.trader.book()[s.mint].lastValueSol, kept, "the 20-second check's reference for the crash exit is unchanged");
  s.tick(5_001);
  s.price(600);
  await s.curve(597);
  assert.equal(s.trader.book()[s.mint], undefined, 'sold once Jupiter agrees');
});

test('LS6 no take-profit and no quote on normal moves: they stay on the 20-second check', async () => {
  const s = await setup();
  const before = s.quotes();
  s.price(1500);
  for (const p of [1500, 1100, 900, 700]) await s.curve(p);
  assert.ok(s.trader.book()[s.mint]);
  assert.equal(s.quotes(), before, 'no request');
  await s.trader.checkExits();
  assert.match(s.sells()[0].reason, /^take-profit hit/);
});

test('LS7 off, during an emergency stop, or with stop-loss and crash exit at 0: nothing happens', async () => {
  for (const extra of [{ liveStop: 0 }, { stopLossPct: 0, crashExitPct: 0 }]) {
    const s = await setup(extra);
    s.price(100);
    await s.curve(100);
    assert.ok(s.trader.book()[s.mint]);
    assert.deepEqual(s.trader.priceWatchList(), []);
  }
  const s = await setup();
  s.trader.startEmergencyStop({ source: 'test' });
  s.price(100);
  await s.curve(100);
  assert.ok(s.trader.book()[s.mint]);
});

test('LS8 many price messages at once, together with the 20-second check, sell once', async () => {
  const s = await setup();
  s.price(600);
  await Promise.all([s.curve(600), s.trader.checkExits(), s.curve(590), s.curve(580), s.trader.checkExits()]);
  assert.equal(s.sells().length, 1);
  assert.equal(s.trader.book()[s.mint], undefined);
});

test('LS9 which curves are watched: open practice pump.fun coins only, updated when they close', async () => {
  const s = await setup();
  assert.deepEqual(s.trader.priceWatchList(), [curveAddress(s.mint)]);
  const other = await setup({}, { mint: randomAddress().replace(/pump$/, 'xxxx') });
  assert.deepEqual(other.trader.priceWatchList(), []);
  const seen = [];
  s.trader.on('price-watch', (l) => seen.push(l));
  s.trader.syncPriceWatch();
  s.trader.syncPriceWatch();
  assert.deepEqual(seen, [[curveAddress(s.mint)]], 'told once');
  await s.trader.sellPosition('practice', s.mint, 1, 'test');
  s.trader.syncPriceWatch();
  assert.deepEqual(seen.at(-1), []);
});

test('LS10 the feed: watches the curve accounts on the same connection, unsubscribes, comes back after a drop; a refusal never looks like a broken trade feed', async () => {
  const conns = [];
  let refuse = false;
  const srv = http.createServer();
  attachWebSocketServer(srv, (c) => {
    conns.push(c);
    c.onText = (m) => {
      if (m.method === 'accountSubscribe' && refuse) c.send({ jsonrpc: '2.0', id: m.id, error: { code: 1, message: 'no' } });
      else if (/Subscribe$/.test(m.method)) c.send({ jsonrpc: '2.0', id: m.id, result: conns.length * 100 + c.messages.length });
    };
  });
  const port = await listen(srv);
  const s = new WalletStream({ url: `ws://127.0.0.1:${port}`, log: quietLog });
  s.backoff = 10;
  const W = randomAddress();
  const C = randomAddress();
  const got = [];
  const bad = [];
  s.on('account', (e) => got.push(e));
  s.on('subscribeError', (e) => bad.push(e));
  s.setAddresses([W]);
  s.start();
  try {
    await waitFor(() => s.subs.has(W), { what: 'wallet' });
    s.setAccounts([C]);
    await waitFor(() => s.accountSubs.has(C), { what: 'curve' });
    const sub = conns[0].messages.find((m) => m.method === 'accountSubscribe');
    assert.deepEqual(sub.params, [C, { encoding: 'base64', commitment: 'processed' }]);
    conns[0].send({ jsonrpc: '2.0', method: 'accountNotification', params: { subscription: s.accountSubs.get(C), result: { value: { data: ['QUJD', 'base64'] } } } });
    await waitFor(() => got.length, { what: 'price' });
    assert.deepEqual(got[0], { address: C, data: 'QUJD' });
    assert.equal(s.lastEventAt, undefined, 'a price is not a trade of a watched wallet');
    s.ws.close();
    await waitFor(() => conns.length === 2 && s.accountSubs.has(C) && s.subs.has(W), { what: 'both again after a reconnect' });
    s.setAccounts([]);
    await waitFor(() => conns[1].messages.some((m) => m.method === 'accountUnsubscribe'), { what: 'unsubscribe' });
    refuse = true;
    s.setAccounts([C]);
    await waitFor(() => conns[1].messages.filter((m) => m.method === 'accountSubscribe').length === 2, { what: 'second try' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bad.length, 0);
    assert.ok(s.subs.has(W), 'the trade feed goes on');
  } finally {
    s.stop();
    srv.closeAllConnections?.();
    srv.close();
  }
});
