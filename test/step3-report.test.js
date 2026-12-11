// Step 3: the report card counts coins still held. Realized, unrealized and net are kept apart, a
// coin without a price is "unavailable" (never 0), and the grade is capped by confidence: no A from
// realized results alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeWallet, createToolbox } from '../src/assistant-tools.js';
import { reportCardText } from '../src/commands.js';
import { CopyTrader } from '../src/trader.js';
import { SOL_MINT } from '../src/parse.js';
import { tmpStore, FakeRpc, FakeJupiter, quietLog, randomAddress, makeTx, tb } from './helpers.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';

const NOW = Date.parse('2026-11-22T18:00:00Z');
const trip = (result_pct, hold_min) => ({ result_pct, hold_min, profit_sol: result_pct / 100 });
// A trader whose finished trades alone would earn an A.
const strong = (money) => ({
  trades_found: 30, buys: 15, sells: 15, looked_back_hours: 30, hours_covered: 28, last_trade: '2026-11-22T15:00:00Z', average_buy_sol: 2, could_not_read: 0,
  round_trips_won: 8, round_trips_lost: 1, round_trips_total_sol: 3,
  round_trips: [trip(80, 240), trip(45, 300), trip(30, 120), trip(25, 600), trip(40, 200), trip(35, 100), trip(20, 90), trip(60, 400), trip(-20, 90)],
  ...(money ? { accounting: money } : {}),
});
const money = (over = {}) => ({ realized_sol: 3, unrealized_sol: 0.2, net_sol: 3.2, net_complete: true, open_positions: 2, unavailable: 0, priced_pct: 100, finished: 9, confidence: 'high', fees_sol: 0.01, tips_sol: 0, ...over });

test('S1: all priced, net up, high confidence: an A is still possible', () => {
  const c = gradeWallet(strong(money()), NOW);
  assert.equal(c.grade, 'A');
  assert.equal(c.confidence, 'high');
  assert.deepEqual(c.money, money());
});

test('S2: up on finished trades but down overall (losses still held): no A or B, and it says so', () => {
  const c = gradeWallet(strong(money({ unrealized_sol: -3.5, net_sol: -0.5 })), NOW);
  assert.equal(c.grade, 'C', 'capped at C');
  assert.ok(c.reasons.some((r) => r.kind === 'bad' && /still held are down 3\.5 SOL/.test(r.text) && /down 0\.5 SOL overall/.test(r.text)), JSON.stringify(c.reasons));
});

test('S3: a coin still held without a price is unavailable: any → at most B; 20% or more of what is held → at most C', () => {
  const some = gradeWallet(strong(money({ unavailable: 1, priced_pct: 90, net_complete: false, confidence: 'medium' })), NOW);
  assert.equal(some.grade, 'B');
  assert.ok(some.reasons.some((r) => /1 coin still held has no price \(unavailable\)/.test(r.text)));
  const many = gradeWallet(strong(money({ unavailable: 2, priced_pct: 60, net_complete: false, confidence: 'low' })), NOW);
  assert.equal(many.grade, 'C');
  assert.ok(many.reasons.some((r) => r.kind === 'bad' && /2 coins still held have no price \(unavailable\): 40% of what they hold/.test(r.text)));
});

test('S4: confidence caps the grade: medium → at most B, low → at most C', () => {
  assert.equal(gradeWallet(strong(money({ confidence: 'medium' })), NOW).grade, 'B');
  assert.equal(gradeWallet(strong(money({ confidence: 'low' })), NOW).grade, 'C');
});

test('S5: the Telegram text shows realized, still held and net apart, "unavailable", and the confidence', () => {
  const c = gradeWallet(strong(money({ unrealized_sol: -0.4, net_sol: 2.6, unavailable: 1, priced_pct: 90, net_complete: false, confidence: 'medium' })), NOW);
  const text = reportCardText(randomAddress(), { looked_back_hours: 30, report_card: c });
  assert.match(text, /Realized \+3 SOL · still held −0\.4 SOL on 1 of 2 coins \(1 unavailable\) · net \+2\.6 SOL \(incomplete\)/);
  assert.match(text, /Confidence: medium/);
  const none = reportCardText(randomAddress(), { report_card: gradeWallet(strong(money({ open_positions: 1, unrealized_sol: null, net_sol: 3, unavailable: 1, priced_pct: 0, net_complete: false, confidence: 'low' })), NOW) });
  assert.match(none, /still held: 1 coin unavailable/);
});

test('S6: check_wallet counts the coins still held, values them with a sell quote, and marks a coin without a quote unavailable', async () => {
  const W = randomAddress();
  const [A, B, C] = [randomAddress(), randomAddress(), randomAddress()];
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter({ [B]: 0.5 }); // B: 1 SOL buys 1e9 units → now worth 0.5 SOL
  const t = new CopyTrader({ store: tmpStore(), rpc, jupiter, log: quietLog, defaults: { buySol: 0.1 } });
  const SOL = 1e9;
  const txs = {
    // A: bought for 1 SOL, sold for 1.5 SOL (the trader paid 5000 lamports each time)
    S1: makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [10 * SOL, 1, 0], post: [9 * SOL - 5000, 1, 0], postTok: [tb(2, A, W, 1000)] }),
    S2: makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [9 * SOL, 1, 0], post: [10.5 * SOL - 5000, 1, 0], preTok: [tb(2, A, W, 1000)], postTok: [tb(2, A, W, 0)] }),
    // B: bought for 1 SOL, still held
    S3: makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [10 * SOL, 1, 0], post: [9 * SOL - 5000, 1, 0], postTok: [tb(2, B, W, 1e9)] }),
    // C: bought for 0.5 SOL, still held, no price
    S4: makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [9 * SOL, 1, 0], post: [8.5 * SOL - 5000, 1, 0], postTok: [tb(2, C, W, 777)] }),
  };
  rpc.getSignaturesForAddress = async () => ['S4', 'S3', 'S2', 'S1'].map((signature, i) => ({ signature, blockTime: 1_790_000_000 - i * 600 }));
  rpc.getTransaction = async (sig) => txs[sig];
  const realOrder = jupiter.order.bind(jupiter);
  jupiter.order = async (o) => {
    if (o.inputMint === C) throw new Error('Jupiter: no price for this token');
    return realOrder(o);
  };
  const r = await createToolbox({ trader: t }).run('check_wallet', { address: W });
  const m = r.accounting;
  assert.equal(m.open_positions, 2);
  assert.equal(m.unavailable, 1);
  assert.ok(Math.abs(m.realized_sol - (1.5 - 0.000005 - 1.000005)) < 1e-9, String(m.realized_sol));
  assert.ok(Math.abs(m.unrealized_sol - (0.5 - 1.000005)) < 1e-9, 'B only (C is unavailable)');
  assert.equal(m.net_complete, false);
  assert.equal(m.priced_pct, 67);
  assert.equal(m.finished, 1);
  assert.equal(m.confidence, 'low');
  assert.equal(r.report_card.confidence, 'low');
  assert.deepEqual(jupiter.orders.filter((o) => o.outputMint === SOL_MINT).map((o) => o.inputMint), [B], 'B quoted for its held amount');
  assert.equal(jupiter.orders.find((o) => o.inputMint === B).amount, 1_000_000_000n);
  assert.ok(jupiter.orders.every((o) => !o.taker), 'quotes only: no transaction is ever asked for');
});

test('Step 3 leaves the live lock permanently on', () => {
  assert.equal(LIVE_LOCK, true);
});
