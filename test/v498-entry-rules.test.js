// v4.9.8 entry rules, all off by default:
//   onlypump (onlyPump)     copy only coins whose address ends in "pump" or "bonk"
//   maxmcap  (maxMcapSol)   skip a coin whose market cap at the trader's price is this many SOL or more
//   maxrise5 (maxRise5Pct)  skip a coin that rose this % or more in the 5 minutes before the trader's buy
// Through the copy engine in practice mode with fake Jupiter and RPC. Nothing here reaches the internet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { RUG_DEFAULTS, isWallet } from '../src/rug-guard.js';
import { Rpc } from '../src/rpc.js';
import { SETTINGS, parseSetting, loadConfig } from '../src/config.js';
import { launchpadOf, coinTypeBlock, marketCapSol, marketCapBlock, rise5, riseBlock } from '../src/entry-rules.js';
import { decide } from '../src/policy.js';
import { Commands } from '../src/commands.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-22T12:00:00Z');
const BAG = 2_000_000_000_000; // raw units the trader buys: 2,000,000 tokens (0.2% of a pump.fun coin)
const mintOf = (end) => randomAddress().slice(0, -4) + end;
// The trader's token account already exists in these transactions, so its rent is not part of the price.
/** Lamports per raw unit of a coin with 1e15 raw units worth `cap` SOL. */
const at = (cap) => (cap / 1e15) * SOL;

function buyTx(trader, mint, price) {
  const paid = Math.round(price * BAG);
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, RENT], post: [100 * SOL - paid - 5000, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, mint, trader, BAG)] });
}

async function setup(extra = {}) {
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const alerts = [];
  const A = randomAddress();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, traderMaxOpen: 0, traderMaxSol: 0, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => T0 });
  await trader.addWallet(A, 'alpha');
  let n = 0;
  const buy = async (mint, cap, ours = cap) => {
    jupiter.prices[mint] = at(ours);
    await trader.processTx(buyTx(A, mint, at(cap)), `b${++n}`, [A], T0);
  };
  const skip = (mint) => trader.state.skips.find((k) => k.mint === mint);
  return { trader, rpc, jupiter, alerts, A, buy, skip };
}

test('E1 the settings: names, keys, ranges, off by default, .env, /set, the AI approval and the settings screen', async () => {
  const want = { onlypump: ['onlyPump', 'protect', 0, 1], maxmcap: ['maxMcapSol', 'protect', 0, 1000000] };
  for (const [name, [key, group, min, max]] of Object.entries(want)) {
    const d = SETTINGS[name];
    assert.deepEqual([d?.key, d?.group, d?.min, d?.max], [key, group, min, max], name);
    for (const f of ['label', 'short', 'hint']) assert.ok(typeof d[f] === 'string' && d[f].length > 5, `${name}.${f}`);
  }
  assert.equal(SETTINGS.onlypump.toggle, true);
  const off = loadConfig({ env: {}, envFile: null }).defaults;
  assert.deepEqual([off.onlyPump, off.maxMcapSol], [0, 0]);
  const on = loadConfig({ env: { ONLY_PUMP: '1', MAX_MCAP_SOL: '300' }, envFile: null }).defaults;
  assert.deepEqual([on.onlyPump, on.maxMcapSol], [1, 300]);
  assert.ok(parseSetting('onlypump', '2').error);
  assert.ok(parseSetting('maxmcap', '-1').error);
  assert.equal(decide('change_setting', { setting: 'maxmcap', value: 300 }).verdict, 'approve');
  const { trader } = await setup();
  const sent = [];
  const cmd = new Commands({ trader, tg: { send: async (t) => sent.push(t), edit: async () => {}, editButtons: async () => {} }, keypair: null, rpc: null, stream: null, log: quietLog });
  await cmd.set(['onlypump', '1']);
  await cmd.set(['maxmcap', '300']);
  assert.deepEqual([trader.settings().onlyPump, trader.settings().maxMcapSol], [1, 300]);
  const view = cmd.settingsView().text;
  for (const name of Object.keys(want)) assert.ok(view.includes(SETTINGS[name].label.replace(/'/g, '&#39;')) || view.includes(SETTINGS[name].label), name);
});

test('E2 the rules on their own: endings are exact, unknown values never block', () => {
  assert.equal(launchpadOf('AbcPump'), null, 'capitals count');
  assert.equal(launchpadOf('Abcpump'), 'pump');
  assert.equal(launchpadOf('Abcbonk'), 'bonk');
  assert.equal(launchpadOf('pumpBAGS'), null);
  assert.equal(launchpadOf(null), null);
  assert.equal(coinTypeBlock('xBAGS', { onlyPump: 0 }), null, 'off');
  assert.equal(marketCapSol(3e-13, 1e15), 300);
  assert.equal(marketCapSol(null, 1e15), null);
  assert.equal(marketCapSol(3e-13, null), null);
  assert.equal(marketCapBlock(null, { maxMcapSol: 300 }), null, 'unknown: not blocked');
  assert.equal(marketCapBlock(299.9, { maxMcapSol: 300 }), null);
  assert.match(marketCapBlock(300, { maxMcapSol: 300 }), /300 SOL/, 'the limit itself is skipped, as in the replay');
  assert.equal(marketCapBlock(1e6, { maxMcapSol: 0 }), null, 'off');
});

test('E3 onlypump 1: a Bags coin is skipped with a clear reason and its own count, before any quote; pump and bonk coins are copied', async () => {
  const { trader, jupiter, buy, skip, alerts } = await setup({ onlyPump: 1 });
  const bags = mintOf('BAGS');
  await buy(bags, 100);
  assert.equal(trader.book()[bags], undefined);
  assert.equal(skip(bags).kind, 'coin-type');
  assert.equal(skip(bags).reason, 'coin type: not a pump.fun or letsbonk coin (its address ends in "BAGS"), and you copy only those (onlypump 1)');
  assert.equal(jupiter.orders.length, 0, 'no quote was asked');
  assert.deepEqual(trader.todayReport().skipReasons, { 'coin type': 1 });
  assert.match(alerts.at(-1), /Skipped.*alpha's buy/s);
  for (const end of ['pump', 'bonk']) {
    const m = mintOf(end);
    await buy(m, 100);
    assert.ok(trader.book()[m], `${end}: copied`);
  }
});

test('E4 maxmcap 300: 412 SOL at their price is skipped before any quote, 250 SOL is copied, even when our price is above the limit', async () => {
  const { trader, jupiter, buy, skip } = await setup({ maxMcapSol: 300 });
  const big = mintOf('pump');
  await buy(big, 412);
  assert.equal(trader.book()[big], undefined);
  assert.equal(skip(big).kind, 'market-cap');
  assert.equal(skip(big).reason, 'market cap: 412 SOL at the price they paid (your limit is 300 SOL)');
  assert.equal(jupiter.orders.length, 0);
  assert.deepEqual(trader.todayReport().skipReasons, { 'market cap': 1 });
  const small = mintOf('bonk');
  await buy(small, 290, 310); // ours +7%: the limit is about the trader's price
  assert.ok(trader.book()[small]);
});

test('E5 maxmcap on another launchpad: the real supply is read; when it cannot be read the coin is judged by the other checks', async () => {
  const { trader, rpc, buy, skip } = await setup({ maxMcapSol: 300 });
  rpc.getTokenSupply = async () => 10n ** 16n; // ten times a pump.fun coin
  const a = mintOf('BAGS');
  await buy(a, 50); // 50 SOL per 1e15 raw = 500 SOL in all
  assert.match(skip(a).reason, /^market cap: 500 SOL/);
  rpc.getTokenSupply = async () => {
    throw new Error('busy');
  };
  const b = mintOf('BAGS');
  await buy(b, 500);
  assert.ok(trader.book()[b], 'unknown supply: copied');
});

test('E6 both off (the default): a Bags coin worth 5000 SOL is copied as before, and its supply is not read', async () => {
  const c = loadConfig({ env: {}, envFile: null }).defaults;
  const { trader, rpc, buy } = await setup({ onlyPump: c.onlyPump, maxMcapSol: c.maxMcapSol });
  let reads = 0;
  rpc.getTokenSupply = async () => (reads++, null);
  const m = mintOf('BAGS');
  await buy(m, 5000);
  assert.ok(trader.book()[m]);
  assert.equal(reads, 0);
  assert.equal(trader.state.skips.length, 0);
  assert.equal(trader.mode, 'practice');
});

test('E7 the groups in the evening summary do not mix', () => {
  assert.equal(CopyTrader.skipGroup('coin type: not a pump.fun or letsbonk coin (its address ends in "x")'), 'coin type');
  assert.equal(CopyTrader.skipGroup('market cap: 412 SOL at the price they paid (your limit is 300 SOL)'), 'market cap');
  assert.equal(CopyTrader.skipGroup('the price is already +20.0% higher than what they paid (your limit is +10%)'), 'price ran away');
});

// ---------------------------------------------------------------- maxrise5: up N% in the 5 minutes before the trader's buy

const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const poolAddress = () => {
  for (;;) {
    const a = randomAddress();
    if (!isWallet(a)) return a; // program-owned accounts are off the ed25519 curve
  }
};
const BT = Math.floor(T0 / 1000) - 1;

/** The trader buys BAG from `pool`, which held `t0` raw tokens before. `curve` = through pump.fun's bonding curve. */
function poolBuy(trader, mint, price, pool, t0, { curve = false, blockTime = BT } = {}) {
  const paid = Math.round(price * BAG);
  const tx = makeTx({ keys: [trader, pool, randomAddress(), randomAddress()], pre: [100 * SOL, 80 * SOL, RENT, RENT], post: [100 * SOL - paid - 5000, 80 * SOL + paid, RENT, RENT], preTok: [tb(3, mint, pool, t0)], postTok: [tb(2, mint, trader, BAG), tb(3, mint, pool, t0 - BAG)] });
  tx.blockTime = blockTime;
  if (curve) tx.meta.innerInstructions = [{ index: 0, instructions: [{ programId: PUMP_PROGRAM, accounts: [mint, pool, trader] }] }];
  return tx;
}
/** An older transaction in which `pool` ends with `t5` raw tokens. */
const oldTx = (mint, pool, t5, blockTime = BT - 301) => ({ ...makeTx({ keys: [randomAddress(), pool], pre: [SOL, SOL], post: [SOL, SOL], preTok: [tb(1, mint, pool, t5)], postTok: [tb(1, mint, pool, t5)] }), blockTime });

async function riseSetup(extra = { maxRise5Pct: 30 }) {
  const w = await setup(extra);
  const asked = [];
  let answer = async () => ({ data: [] });
  w.rpc.getTransactionsBefore = async (...a) => (asked.push(a), answer(...a));
  const pool = poolAddress();
  let n = 0;
  const buyFrom = async (mint, t0, opts = {}) => {
    w.jupiter.prices[mint] = at(100);
    await w.trader.processTx(poolBuy(w.A, mint, at(100), pool, t0, opts), `r${++n}`, [w.A], T0);
  };
  return { ...w, asked, pool, buyFrom, answer: (f) => (answer = f) };
}

test('E8 maxrise5: the setting, and the price rise worked out from the pool (reference values of the replay spec)', () => {
  const d = SETTINGS.maxrise5;
  assert.deepEqual([d.key, d.group, d.min, d.max], ['maxRise5Pct', 'protect', 0, 100000]);
  assert.equal(loadConfig({ env: {}, envFile: null }).defaults.maxRise5Pct, 0, 'off by default');
  assert.equal(loadConfig({ env: { MAX_RISE5_PCT: '30' }, envFile: null }).defaults.maxRise5Pct, 30);
  const pool = (t0, curve) => ({ gave: 10n ** 12n, tokensAfter: BigInt(t0) - 10n ** 12n, curve });
  assert.ok(Math.abs(rise5(pool(800e12, true), 900e12) - ((973 / 873) ** 2 - 1)) < 1e-9, 'bonding curve: +24.2%');
  assert.ok(Math.abs(rise5(pool(200e12, false), 240e12) - 0.44) < 1e-9, 'pool: +44%');
  assert.ok(rise5(pool(240e12, false), 200e12) < 0, 'a falling coin');
  assert.equal(rise5(null, 1e12), null);
  assert.equal(rise5({ gave: 1n, tokensAfter: null }, 1e12), null);
  assert.equal(rise5(pool(200e12, false), null), null);
  assert.equal(rise5(pool(200e12, false), 0), null, 'an emptied pool says nothing');
  assert.equal(riseBlock(null, { maxRise5Pct: 30 }), null, 'unknown: not blocked');
  assert.equal(riseBlock(0.29, { maxRise5Pct: 30 }), null);
  assert.match(riseBlock(0.3, { maxRise5Pct: 30 }), /^price spike: up 30% in the 5 minutes before they bought \(your limit is 30%\)$/);
  assert.equal(riseBlock(9, { maxRise5Pct: 0 }), null, 'off');
  assert.equal(CopyTrader.skipGroup(riseBlock(0.5, { maxRise5Pct: 30 })), 'price spike');
});

test('E9 maxrise5 30: a coin up 44% in the 5 minutes before is skipped, one up 10% is copied; both record the figure', async () => {
  const { trader, buyFrom, answer, asked, pool, skip } = await riseSetup();
  const m = mintOf('pump');
  answer(async () => ({ data: [oldTx(m, randomAddress(), 5), oldTx(m, pool, 240e12)] })); // the first one shows another pool
  await buyFrom(m, 200e12);
  assert.equal(trader.book()[m], undefined);
  assert.equal(skip(m).kind, 'price-spike');
  assert.equal(skip(m).rise5, 44);
  assert.equal(skip(m).reason, 'price spike: up 44% in the 5 minutes before they bought (your limit is 30%)');
  assert.deepEqual(trader.todayReport().skipReasons, { 'price spike': 1 });
  assert.deepEqual(asked[0].slice(0, 2), [m, BT - 300], 'asked for the coin, up to 5 minutes before their buy');
  const k = mintOf('pump');
  answer(async () => ({ data: [oldTx(k, pool, 209.8e12)] }));
  await buyFrom(k, 200e12);
  assert.ok(trader.book()[k]);
  assert.equal(trader.book()[k].rise5, 10);
  assert.equal(trader.state.history.at(-1).rise5, 10);
});

test('E10 maxrise5 on the bonding curve counts the virtual tokens: 800 → from 900 is +24% (copied at 30, skipped at 20)', async () => {
  for (const [limit, copied] of [[30, true], [20, false]]) {
    const { trader, buyFrom, answer, pool } = await riseSetup({ maxRise5Pct: limit });
    const m = mintOf('pump');
    answer(async () => ({ data: [oldTx(m, pool, 900e12)] }));
    await buyFrom(m, 800e12, { curve: true });
    assert.equal(!!trader.book()[m], copied, `limit ${limit}`);
  }
});

test('E11 maxrise5 unknown (a new coin, an error, no pool, no block time, a slow answer): copied, and recorded as unknown', async () => {
  const w = await riseSetup();
  const go = async (what, opts, f) => {
    const m = mintOf('pump');
    w.answer(f ?? (async () => ({ data: [] })));
    await w.buyFrom(m, 200e12, opts);
    assert.ok(w.trader.book()[m], what);
    assert.equal(w.trader.book()[m].rise5, 'unknown', what);
  };
  await go('under 5 minutes old');
  await go('an error', {}, async () => {
    throw Object.assign(new Error('rate limited'), { code: 429 });
  });
  await go('nonsense', {}, async () => ({ data: 'x' }));
  await go('no block time', { blockTime: null });
  const t = Date.now();
  await go('no answer', {}, () => new Promise(() => {}));
  assert.ok(Date.now() - t < 2500, 'waited about a second at most');
  const m = mintOf('pump');
  await w.buy(m, 100); // no pool in the trader's transaction
  assert.equal(w.trader.book()[m].rise5, 'unknown');
});

test('E12 maxrise5: a service without this call is asked once, then not again this session', async () => {
  const { trader, buyFrom, answer, asked } = await riseSetup();
  answer(async () => {
    throw Object.assign(new Error('Method not found'), { code: -32601 });
  });
  const a = mintOf('pump');
  const b = mintOf('pump');
  await buyFrom(a, 200e12);
  await buyFrom(b, 200e12);
  assert.ok(trader.book()[a] && trader.book()[b]);
  assert.equal(asked.length, 1);
});

test('E13 maxrise5 runs next to the price quote (no added wait), and off means no call and nothing recorded', async () => {
  const on = await riseSetup();
  const order = on.jupiter.order.bind(on.jupiter);
  let askedBeforeQuoteEnded = false;
  on.jupiter.order = async (o) => {
    await new Promise((r) => setTimeout(r, 20));
    askedBeforeQuoteEnded = on.asked.length === 1;
    return order(o);
  };
  await on.buyFrom(mintOf('pump'), 200e12);
  assert.ok(askedBeforeQuoteEnded);
  const off = await riseSetup({ maxRise5Pct: 0 });
  const m = mintOf('pump');
  await off.buyFrom(m, 200e12);
  assert.equal(off.asked.length, 0);
  assert.equal('rise5' in off.trader.book()[m], false);
  assert.equal('rise5' in off.trader.state.history.at(-1), false);
});

test('E14 the RPC call: one getTransactionsForAddress, newest first, version-1 transactions allowed, one-second limit', async () => {
  const rpc = new Rpc('http://127.0.0.1:1/');
  let got = null;
  rpc.call = async (...a) => ((got = a), { data: [] });
  await rpc.getTransactionsBefore('MINT', 1000);
  assert.deepEqual(got, ['getTransactionsForAddress', ['MINT', { transactionDetails: 'full', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, sortOrder: 'desc', limit: 3, filters: { status: 'succeeded', blockTime: { lte: 1000 } } }], { timeoutMs: 1000 }]);
});
