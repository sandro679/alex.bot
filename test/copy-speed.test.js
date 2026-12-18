// v4.9.7 copy speed (asked on 18 Dec 2026: "make Alex bot run faster"). Measured on the PC: the feed on
// Helius' free plan tells the bot about a trade ~2 s after its block; reading the transaction took 120–350 ms
// after that, a Jupiter quote ~260 ms. These tests pin the three changes: the transaction is read at once and
// then every 100 ms (was: wait 150 ms, then every 150 ms); a copy below the trader's price no longer waits for
// a second "can we sell it back?" quote; and each copy records when its price was fixed and when it was decided.
// Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CopyTrader } from '../src/trader.js';
import { Rpc } from '../src/rpc.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { encode } from '../src/base58.js';
import { SOL_MINT } from '../src/parse.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}
function buyTx(trader, mint, price) {
  const paid = price * 1_000_000;
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - paid - 5000 - RENT, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, mint, trader, 1_000_000)] });
}

test('CS1 the transaction is read at once, then every 100 ms', async (t) => {
  // Mocked clock: the same result however busy the machine is.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const flush = () => new Promise((r) => setImmediate(r));
  const rpc = new Rpc('http://127.0.0.1:9', { log: quietLog });
  const calls = [];
  rpc.getTransaction = async () => {
    calls.push(Date.now());
    return calls.length >= 3 ? { ok: true } : null;
  };
  const p = rpc.waitForTransaction('sig');
  assert.equal(calls.length, 1, 'first read at once (was after 150 ms)');
  await flush();
  t.mock.timers.tick(99);
  await flush();
  assert.equal(calls.length, 1, 'not again before 100 ms (the free Helius plan limits requests)');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 2, 'second read at 100 ms (was 300 ms)');
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(await p, { ok: true });
  assert.deepEqual(calls, [0, 100, 200]);
});

async function setup() {
  const jupiter = new FakeJupiter();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 50, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0 };
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async () => {}, log: quietLog, defaults });
  const A = wallet();
  await trader.addWallet(A, 'alpha');
  return { trader, jupiter, A };
}
const sellBackQuotes = (jupiter, mint) => jupiter.orders.filter((o) => o.inputMint === mint && o.outputMint === SOL_MINT).length;

test('CS2 a copy up to 20% below the trader\'s price needs one sell-back quote, not two', async () => {
  for (const ours of [1000, 950, 850]) {
    const { trader, jupiter, A } = await setup();
    const m = randomAddress();
    jupiter.prices[m] = ours; // the trader paid 1000 per raw unit
    await trader.processTx(buyTx(A, m, 1000), `b${ours}`, [A], Date.now());
    assert.ok(trader.book()[m], `copied at ${ours}`);
    assert.equal(sellBackQuotes(jupiter, m), 1, `one sell-back quote at ${ours}`);
  }
  // further below than that, the quote is asked again for exactly what we'd get (review H1 still holds)
  const { trader, jupiter, A } = await setup();
  const m = randomAddress();
  jupiter.prices[m] = 700;
  await trader.processTx(buyTx(A, m, 1000), 'b700', [A], Date.now());
  assert.equal(sellBackQuotes(jupiter, m), 2);
  assert.equal(trader.mode, 'practice');
});

test('CS3 each copy records when its price was fixed and when it was decided, in seconds after the trade showed up', async () => {
  const { trader, jupiter, A } = await setup();
  const m = randomAddress();
  jupiter.prices[m] = 1000;
  await trader.processTx(buyTx(A, m, 1000), 'b1', [A], Date.now());
  const h = trader.state.history.at(-1);
  assert.equal(h.side, 'buy');
  assert.ok(Number.isFinite(h.priceSec) && Number.isFinite(h.decideSec), JSON.stringify(h));
  assert.ok(h.priceSec <= h.decideSec && h.decideSec <= h.lagSec);
});
