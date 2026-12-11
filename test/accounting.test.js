// Step 3: the shared accounting module (src/accounting.js), also used by Trader Intelligence.
// Average cost with fees; realized, unrealized and net kept apart; open positions counted;
// a coin without a price is "unavailable", never 0.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coinBooks, valueBooks, confidence, txCosts, JITO_TIP_ACCOUNTS } from '../src/accounting.js';
import { makeTx, randomAddress } from './helpers.js';

const A = 'MintA1111111111111111111111111111111111111';
const B = 'MintB1111111111111111111111111111111111111';
const close = (x, y, msg) => assert.ok(Math.abs(x - y) < 1e-9, `${msg ?? ''} ${x} != ${y}`);

test('A1: average cost includes the fee; a partial sell takes its share of the basis', () => {
  const { coins } = coinBooks([
    { t: 1, side: 'buy', mint: A, amount: 1000n, sol: 1, fee: 0.000005 },
    { t: 2, side: 'buy', mint: A, amount: '500', sol: 1, fee: 0.000005 },
    { t: 3, side: 'sell', mint: A, amount: 750n, sol: 1.2, fee: 0.000005 },
  ]);
  const c = coins.get(A);
  assert.equal(c.held, 750n);
  close(c.costSol, 1.000005, 'remaining basis');
  close(c.realizedSol, 1.2 - 0.000005 - 1.000005, 'realized');
  close(c.feesSol, 0.000015);
  assert.equal(c.finished.length, 0, 'half still held: not a finished trade');
});

test('A2: a full sale finishes the trade (win or loss); dust up to 3% is written off', () => {
  const { coins } = coinBooks([
    { t: 10, side: 'buy', mint: A, amount: 1000n, sol: 1 },
    { t: 20, side: 'sell', mint: A, amount: 980n, sol: 0.5 },
    { t: 30, side: 'buy', mint: B, amount: 100n, sol: 2 },
    { t: 40, side: 'sell', mint: B, amount: 100n, sol: 3 },
  ]);
  const a = coins.get(A);
  assert.equal(a.held, 0n);
  close(a.costSol, 0);
  assert.equal(a.finished.length, 1);
  close(a.finished[0].resultSol, -0.5, 'the dust basis counts as lost');
  close(a.finished[0].resultPct, -50);
  assert.equal(a.finished[0].openedAt, 10);
  assert.equal(a.finished[0].closedAt, 20);
  const b = coins.get(B);
  close(b.finished[0].resultSol, 1);
  const v = valueBooks(coinBooks([
    { t: 10, side: 'buy', mint: A, amount: 1000n, sol: 1 },
    { t: 20, side: 'sell', mint: A, amount: 980n, sol: 0.5 },
    { t: 30, side: 'buy', mint: B, amount: 100n, sol: 2 },
    { t: 40, side: 'sell', mint: B, amount: 100n, sol: 3 },
  ]));
  assert.equal(v.finished, 2);
  assert.equal(v.wins, 1);
  assert.equal(v.losses, 1);
  assert.equal(v.openPositions, 0);
  assert.equal(v.pricedShare, 1, 'nothing open: fully priced');
  close(v.realizedSol, 0.5);
  close(v.netSol, 0.5);
  assert.equal(v.netComplete, true);
});

test('A3: an open position is valued by its quote; without a quote it is unavailable, never 0', () => {
  const books = coinBooks([
    { t: 1, side: 'buy', mint: A, amount: 1000n, sol: 1 },
    { t: 2, side: 'buy', mint: B, amount: 1000n, sol: 3 },
    { t: 3, side: 'sell', mint: B, amount: 500n, sol: 2 },
  ]);
  const priced = valueBooks(books, new Map([[A, 0.4], [B, 1.8]]));
  assert.equal(priced.openPositions, 2);
  close(priced.openCostSol, 2.5);
  close(priced.unrealizedSol, (0.4 - 1) + (1.8 - 1.5));
  close(priced.realizedSol, 0.5);
  close(priced.netSol, 0.5 - 0.6 + 0.3);
  assert.equal(priced.netComplete, true);
  assert.equal(priced.pricedShare, 1);

  const half = valueBooks(books, new Map([[A, 0.4]])); // B has no quote
  assert.equal(half.unpricedCount, 1);
  assert.deepEqual(half.unpricedMints, [B]);
  close(half.unpricedCostSol, 1.5);
  close(half.pricedShare, 1 / 2.5);
  close(half.unrealizedSol, -0.6, 'only the priced coin');
  assert.equal(half.netComplete, false, 'net is incomplete while a coin is unavailable');
  const none = valueBooks(books, new Map([[A, null]]));
  assert.equal(none.unpricedCount, 2, 'a null quote is unavailable too');
  assert.equal(none.pricedShare, 0);
  assert.equal(none.unrealizedSol, null, 'no priced coin at all: unrealized is unavailable, not 0');
});

test('A4: sells without a buy are unmatched; selling more than was bought only counts the bought part', () => {
  const { coins, unmatchedSells } = coinBooks([
    { t: 1, side: 'sell', mint: A, amount: 100n, sol: 1 },
    { t: 2, side: 'buy', mint: B, amount: 100n, sol: 1 },
    { t: 3, side: 'sell', mint: B, amount: 400n, sol: 4 }, // 300 were bought before the window
  ]);
  assert.equal(unmatchedSells, 1);
  assert.equal(coins.has(A), false);
  const b = coins.get(B);
  close(b.realizedSol, 0, 'a quarter of the proceeds for the 100 bought here');
  assert.equal(b.finished.length, 1);
  assert.equal(b.excessSold, 300n);
});

test('A5: a trade with an unknown SOL amount makes the coin unknown (left out, counted)', () => {
  const books = coinBooks([
    { t: 1, side: 'buy', mint: A, amount: 100n, sol: null },
    { t: 2, side: 'sell', mint: A, amount: 100n, sol: 1 },
    { t: 3, side: 'buy', mint: B, amount: 100n, sol: 1 },
  ]);
  const v = valueBooks(books, new Map([[B, 1]]));
  assert.equal(v.unknownCoins, 1);
  assert.equal(v.finished, 0);
  assert.equal(v.openPositions, 1);
  close(v.realizedSol, 0);
});

test('A6: costs are counted once: gross − net = fees + tips (cost drag)', () => {
  const books = coinBooks([
    { t: 1, side: 'buy', mint: A, amount: 100n, sol: 1.01, fee: 0.001, tip: 0.01 },
    { t: 2, side: 'sell', mint: A, amount: 100n, sol: 1.49, fee: 0.001, tip: 0.01 },
  ]);
  const v = valueBooks(books);
  close(v.grossRealizedSol, 1.5 - 1.0);
  close(v.realizedSol, 1.49 - 0.001 - 1.011);
  close(v.feesSol, 0.002);
  close(v.tipsSol, 0.02);
  close(v.costDragSol, v.grossNetSol - v.netSol);
  close(v.costDragSol, 0.022);
});

test('A7: txCosts: the fee only when this wallet paid it; Jito tips only in its own transactions', () => {
  const W = randomAddress();
  const tipAcct = JITO_TIP_ACCOUNTS[0];
  const own = makeTx({ keys: [W, tipAcct, randomAddress()], pre: [5e9, 1e9, 0], post: [4e9, 1e9 + 2_000_000, 0], fee: 15_000 });
  const c = txCosts(own, W);
  close(c.fee, 0.000015);
  close(c.tip, 0.002);
  const relayed = makeTx({ keys: [randomAddress(), W, tipAcct], pre: [5e9, 1e9, 1e9], post: [5e9, 1e9, 1e9 + 2_000_000], fee: 15_000 });
  assert.deepEqual(txCosts(relayed, W), { fee: 0, tip: 0 }, 'someone else paid');
  assert.deepEqual(txCosts(null, W), { fee: 0, tip: 0 });
  assert.deepEqual(txCosts({ meta: { fee: 'x' }, transaction: { message: { accountKeys: [W] } } }, W), { fee: 0, tip: 0 }, 'a broken fee is 0, never a crash');
});

test('A8: confidence: low under 5 finished trades or under 80% priced; high needs 8+, all priced, few unreadable', () => {
  assert.equal(confidence({ finished: 4, pricedShare: 1 }), 'low');
  assert.equal(confidence({ finished: 20, pricedShare: 0.79 }), 'low');
  assert.equal(confidence({ finished: 5, pricedShare: 1 }), 'medium');
  assert.equal(confidence({ finished: 20, pricedShare: 0.9 }), 'medium');
  assert.equal(confidence({ finished: 20, pricedShare: 1, unreadable: 3 }), 'medium');
  assert.equal(confidence({ finished: 8, pricedShare: 1, unreadable: 2 }), 'high');
});
