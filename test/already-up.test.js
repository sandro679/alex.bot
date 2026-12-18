// v4.9.5 "already up" rule (asked on 18 Dec 2026): once a coin's price was 50% or more above our first
// buy of it, the bot doesn't buy that coin a second time. For every copied trader (the setting, 0 = off).
// The price the bot sees: the coin's value while we hold it, the price we sold at, and the price quoted
// for a new buy. Through the copy engine (CopyTrader with fake Jupiter and RPC, practice mode).
// Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { CopyTrader } from '../src/trader.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { SETTINGS, parseSetting, loadConfig } from '../src/config.js';
import { Commands } from '../src/commands.js';
import { encode } from '../src/base58.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-18T12:00:00Z');

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

/** The trader buys 1,000,000 raw tokens at `price` lamports each (the coin's price at that moment). */
function buyTx(trader, mint, price) {
  const paid = price * 1_000_000;
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - paid - 5000 - RENT, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, mint, trader, 1_000_000)] });
}
function sellTx(trader, mint) {
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10 * SOL + SOL / 2, 50 * SOL - SOL / 2 - 5000, RENT], preTok: [tb(2, mint, trader, 1_000_000)], postTok: [tb(2, mint, trader, 0)] });
}

async function setup(extra = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, ...extra };
  const store = tmpStore();
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  const A = wallet();
  const B = wallet();
  await trader.addWallet(A, 'alpha');
  await trader.addWallet(B, 'bravo');
  let n = 0;
  const coin = (price = 1000) => {
    const m = randomAddress();
    jupiter.prices[m] = price;
    return m;
  };
  /** The trader buys at the coin's current price. */
  const buy = async (who, mint) => trader.processTx(buyTx(who, mint, jupiter.prices[mint]), `b${++n}`, [who], clock);
  const sell = async (who, mint) => trader.processTx(sellTx(who, mint), `s${++n}`, [who], clock);
  const price = (mint, p) => (jupiter.prices[mint] = p);
  const skips = (kind) => trader.state.skips.filter((k) => k.kind === kind);
  const buysOf = (mint) => trader.state.history.filter((h) => h.side === 'buy' && h.mint === mint).length;
  return { trader, store, jupiter, alerts, A, B, coin, buy, sell, price, skips, buysOf, tick: (ms) => (clock += ms) };
}

test('AU1 a coin seen +60% above our first buy while we held it is not bought a second time; the skip is recorded and told once', async () => {
  const { trader, A, coin, buy, sell, price, skips, buysOf, alerts } = await setup();
  const m = coin(1000);
  await buy(A, m);
  assert.ok(trader.book()[m], 'first buy copied');
  price(m, 1600);
  await trader.samplePrices(); // the bot checks each open coin's value once a minute
  price(m, 1100);
  await sell(A, m);
  assert.equal(trader.book()[m], undefined, 'sold with the trader');
  await buy(A, m);
  assert.equal(trader.book()[m], undefined, 'not bought a second time');
  assert.equal(buysOf(m), 1);
  const s = skips('already-up');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /^📈 already up: this coin was \+60% above our first buy \(your limit is \+50%\), so I don't buy it a second time$/);
  assert.equal(CopyTrader.skipGroup(s[0].reason), 'already up');
  assert.equal(alerts.filter((a) => /already up/.test(a)).length, 1);
  await buy(A, m);
  assert.equal(skips('already-up').length, 2, 'every later buy is skipped too');
  assert.equal(alerts.filter((a) => /already up/.test(a)).length, 1, 'told once per coin per day');
  assert.equal(trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
});

test('AU2 a rise under the limit does not block: the coin is bought again, and the first buy stays the reference', async () => {
  const { trader, A, coin, buy, sell, price, skips, buysOf } = await setup();
  const m = coin(1000);
  await buy(A, m);
  price(m, 1400);
  await trader.samplePrices();
  await sell(A, m);
  price(m, 1200);
  await buy(A, m);
  assert.ok(trader.book()[m], '+40% is under +50%: bought again');
  assert.equal(buysOf(m), 2);
  assert.equal(skips('already-up').length, 0);
  // the reference is still the FIRST buy (1000), not the second (1200): 1550 is +55% from it
  price(m, 1550);
  await trader.samplePrices();
  await sell(A, m);
  price(m, 1300);
  await buy(A, m);
  assert.equal(trader.book()[m], undefined);
  assert.equal(skips('already-up').length, 1);
  assert.match(skips('already-up')[0].reason, /\+55% above our first buy/);
});

test('AU3 the price quoted for a new buy counts: a coin bought and sold flat, then quoted +55%, is not bought again', async () => {
  const { trader, A, coin, buy, sell, price, skips, buysOf } = await setup();
  const m = coin(1000);
  await buy(A, m);
  await sell(A, m);
  price(m, 1550); // it ran while we were out
  await buy(A, m);
  assert.equal(trader.book()[m], undefined);
  assert.equal(buysOf(m), 1);
  assert.match(skips('already-up')[0].reason, /\+55% above our first buy/);
  // the first buy itself is never blocked, whatever the price: there is nothing to compare with
  const fresh = coin(5000);
  await buy(A, fresh);
  assert.ok(trader.book()[fresh]);
});

test('AU4 the price we sold at counts', async () => {
  const { trader, A, coin, buy, sell, price, skips } = await setup();
  const m = coin(1000);
  await buy(A, m);
  price(m, 1700);
  await sell(A, m); // copied sell at +70%, never sampled before
  price(m, 1000);
  await buy(A, m);
  assert.equal(trader.book()[m], undefined);
  assert.match(skips('already-up')[0].reason, /\+70% above our first buy/);
});

test('AU5 it is about the coin, not the trader: a coin first bought from alpha is not bought from bravo after it ran', async () => {
  const { trader, A, B, coin, buy, sell, price, skips } = await setup();
  const m = coin(1000);
  await buy(A, m);
  price(m, 1600);
  await trader.samplePrices();
  await sell(A, m);
  await buy(B, m);
  assert.equal(trader.book()[m], undefined);
  assert.equal(skips('already-up')[0].source, B);
});

test('AU6 the setting: /set rebuy, 0 = off, default 50 (REBUY_MAX_RISE_PCT); with it off the coin is bought again', async () => {
  assert.equal(RUG_DEFAULTS.rebuyMaxRisePct, 50);
  assert.equal(SETTINGS.rebuy.key, 'rebuyMaxRisePct');
  assert.equal(SETTINGS.rebuy.group, 'rug');
  assert.equal(parseSetting('rebuy', '0').value, 0);
  assert.equal(parseSetting('rebuy', '100').value, 100);
  assert.ok(parseSetting('rebuy', '-5').error);
  assert.ok(parseSetting('rebuy', '2000').error);
  assert.equal(loadConfig({ env: {}, envFile: null }).defaults.rebuyMaxRisePct, 50);
  assert.equal(loadConfig({ env: { REBUY_MAX_RISE_PCT: '80' }, envFile: null }).defaults.rebuyMaxRisePct, 80);

  const { trader, A, coin, buy, sell, price, skips, buysOf } = await setup();
  const sent = [];
  const tg = { send: async (text) => sent.push(text), edit: async () => {}, editButtons: async () => {} };
  const cmd = new Commands({ trader, tg, keypair: null, rpc: null, stream: null, log: quietLog });
  await cmd.handle('set', ['rebuy', '0']);
  assert.equal(trader.settings().rebuyMaxRisePct, 0);
  const m = coin(1000);
  await buy(A, m);
  price(m, 3000);
  await trader.samplePrices();
  await sell(A, m);
  await buy(A, m);
  assert.ok(trader.book()[m], 'rule off: bought again');
  assert.equal(buysOf(m), 2);
  assert.equal(skips('already-up').length, 0);
});

test('AU7 a coin already open before v4.9.5 gets its reference from that position; the record survives a restart', async () => {
  const { trader, store, A, coin, buy, sell, price, skips } = await setup();
  const m = coin(1000);
  await buy(A, m);
  delete trader.state.firstBuys; // as if bought by v4.9.0
  price(m, 1600);
  await trader.samplePrices();
  assert.equal(trader.state.firstBuys.practice[m].best >= 1.6 - 1e-9, true);
  await sell(A, m);
  store.saveNow();
  const disk = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.ok(disk.firstBuys.practice[m].best >= 1.6 - 1e-9, 'saved in state.json');
  assert.equal(disk.firstBuys.practice[m].p, 0.1 / 100_000, 'the position\'s own price: 0.1 SOL for 100,000 raw units');
  await buy(A, m);
  assert.equal(skips('already-up').length, 1);
});
