import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSwaps, SOL_MINT, USDC_MINT } from '../src/parse.js';
import { makeTx, tb, randomAddress } from './helpers.js';

const T = randomAddress(); // the trader we copy
const MINT = randomAddress();
const MINT2 = randomAddress();
const POOL = randomAddress();
const RELAYER = randomAddress();
const SOL = 1_000_000_000;
const RENT = 2_039_280;

test('SOL buy on pump.fun / Raydium style DEX', () => {
  const tx = makeTx({
    keys: [T, POOL, randomAddress()],
    pre: [10 * SOL, 50 * SOL, 0],
    post: [10 * SOL - 1 * SOL - 5000 - RENT, 51 * SOL, RENT],
    postTok: [tb(2, MINT, T, 1_000_000)],
  });
  const ev = detectSwaps(tx, T);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].side, 'buy');
  assert.equal(ev[0].mint, MINT);
  assert.equal(ev[0].amount, 1_000_000n);
  assert.ok(Math.abs(ev[0].sizeSol - 1.00204) < 0.0001);
});

test('partial sell reports the share sold', () => {
  const tx = makeTx({
    keys: [T, POOL, randomAddress()],
    pre: [5 * SOL, 50 * SOL, RENT],
    post: [5 * SOL + 0.5 * SOL - 5000, 49.5 * SOL, RENT],
    preTok: [tb(2, MINT, T, 1000)],
    postTok: [tb(2, MINT, T, 400)],
  });
  const ev = detectSwaps(tx, T);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].side, 'sell');
  assert.equal(ev[0].fraction, 0.6);
});

test('full sell where the token account is closed', () => {
  const tx = makeTx({
    keys: [T, POOL, randomAddress()],
    pre: [5 * SOL, 50 * SOL, RENT],
    post: [5 * SOL + 0.8 * SOL + RENT - 5000, 49.2 * SOL, 0],
    preTok: [tb(2, MINT, T, 1000)],
    postTok: [],
  });
  const ev = detectSwaps(tx, T);
  assert.equal(ev[0].side, 'sell');
  assert.equal(ev[0].fraction, 1);
});

test('Fomo-style trade: relayer signs and pays, trader pays in USDC and is not in the account list', () => {
  const traderUsdc = randomAddress();
  const traderToken = randomAddress();
  const tx = makeTx({
    keys: [RELAYER, traderUsdc, traderToken, POOL],
    pre: [3 * SOL, RENT, 0, 9 * SOL],
    post: [3 * SOL - 5000 - RENT, RENT, RENT, 9 * SOL],
    preTok: [tb(1, USDC_MINT, T, 100_000_000)],
    postTok: [tb(1, USDC_MINT, T, 50_000_000), tb(2, MINT, T, 777_000)],
  });
  const ev = detectSwaps(tx, T, { solPriceUsd: 200 });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].side, 'buy');
  assert.equal(ev[0].usdChange, -50);
  assert.equal(ev[0].sizeSol, 0.25);
  assert.equal(detectSwaps(tx, T)[0].sizeSol, null, 'unknown SOL price → size unknown, not filtered out');
  assert.deepEqual(detectSwaps(tx, RELAYER), [], 'the relayer itself did not trade');
});

test('Fomo-style sell into USDC', () => {
  const tx = makeTx({
    keys: [RELAYER, randomAddress(), randomAddress()],
    pre: [3 * SOL, RENT, RENT],
    post: [3 * SOL - 5000, RENT, RENT],
    preTok: [tb(1, USDC_MINT, T, 0), tb(2, MINT, T, 777_000)],
    postTok: [tb(1, USDC_MINT, T, 80_000_000), tb(2, MINT, T, 0)],
  });
  const ev = detectSwaps(tx, T);
  assert.equal(ev[0].side, 'sell');
  assert.equal(ev[0].fraction, 1);
});

test('buy routed through wrapped SOL', () => {
  const tx = makeTx({
    keys: [T, randomAddress(), randomAddress()],
    pre: [2 * SOL, RENT, 0],
    post: [2 * SOL - 5000, RENT, RENT],
    preTok: [tb(1, SOL_MINT, T, 1 * SOL, 9)],
    postTok: [tb(1, SOL_MINT, T, 0, 9), tb(2, MINT, T, 5000)],
  });
  const ev = detectSwaps(tx, T);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].side, 'buy');
  assert.ok(Math.abs(ev[0].sizeSol - 1) < 0.001);
});

test('token-to-token swap gives a sell and a buy', () => {
  const tx = makeTx({
    keys: [T, randomAddress(), randomAddress()],
    pre: [SOL, RENT, RENT],
    post: [SOL - 5000, RENT, RENT],
    preTok: [tb(1, MINT, T, 1000), tb(2, MINT2, T, 0)],
    postTok: [tb(1, MINT, T, 0), tb(2, MINT2, T, 30)],
  });
  const sides = detectSwaps(tx, T).map((e) => `${e.side}:${e.mint === MINT ? 'A' : 'B'}`).sort();
  assert.deepEqual(sides, ['buy:B', 'sell:A']);
});

test('ignores airdrops, transfers, failed transactions and plain fee payments', () => {
  const airdrop = makeTx({ keys: [randomAddress(), randomAddress()], pre: [SOL, 0], post: [SOL - RENT, RENT], postTok: [tb(1, MINT, T, 1e9)] });
  assert.deepEqual(detectSwaps(airdrop, T), []);
  const sendAway = makeTx({ keys: [T, randomAddress()], pre: [SOL, RENT], post: [SOL - 5000, RENT], preTok: [tb(1, MINT, T, 10)], postTok: [tb(1, MINT, T, 0)] });
  assert.deepEqual(detectSwaps(sendAway, T), []);
  const failed = makeTx({ keys: [T], pre: [SOL], post: [SOL - 5000], postTok: [tb(1, MINT, T, 10)], err: { InstructionError: [0, 'Custom'] } });
  assert.deepEqual(detectSwaps(failed, T), []);
  const feeOnly = makeTx({ keys: [T], pre: [SOL], post: [SOL - 5000] });
  assert.deepEqual(detectSwaps(feeOnly, T), []);
  assert.deepEqual(detectSwaps(null, T), []);
});

test('works with string account keys and lookup-table addresses', () => {
  const tx = makeTx({ keys: [randomAddress()], pre: [SOL, 3 * SOL, 0], post: [SOL - 5000, 2 * SOL - RENT, RENT], postTok: [tb(2, MINT, T, 9)], stringKeys: true });
  tx.meta.loadedAddresses = { writable: [T, randomAddress()], readonly: [] };
  const ev = detectSwaps(tx, T);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].side, 'buy');
  assert.ok(Math.abs(ev[0].sizeSol - 1.002) < 0.001);
});
