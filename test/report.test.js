// Wallet report card (grade A–F with reasons) and the copy-cost numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gradeWallet, roundTrips } from '../src/assistant-tools.js';
import { reportCardText } from '../src/commands.js';
import { dashView } from '../src/dashboard.js';
import { CopyTrader } from '../src/trader.js';
import { tmpStore, FakeRpc, FakeJupiter, quietLog, randomAddress } from './helpers.js';

const NOW = Date.parse('2026-11-22T18:00:00Z');
const base = (over = {}) => ({ trades_found: 20, buys: 10, sells: 10, looked_back_hours: 30, hours_covered: 28, last_trade: '2026-11-22T15:00:00Z', average_buy_sol: 2, could_not_read: 0, round_trips_won: 0, round_trips_lost: 0, round_trips_total_sol: 0, round_trips: [], ...over });
const trip = (result_pct, hold_min, profit_sol = result_pct / 100) => ({ result_pct, hold_min, profit_sol });

test('report card: a good, patient, recent trader gets an A or B', () => {
  const c = gradeWallet(base({ round_trips_won: 4, round_trips_lost: 1, round_trips_total_sol: 1.2, round_trips: [trip(80, 240), trip(45, 300), trip(30, 120), trip(25, 600), trip(-20, 90)] }), NOW);
  assert.ok(['A', 'B'].includes(c.grade), c.grade);
  assert.match(c.verdict, /practice mode first/);
  assert.ok(c.reasons.some((r) => r.kind === 'good' && /Won 4 of 5/.test(r.text)));
  assert.equal(c.win_rate, 80);
  assert.equal(c.median_hold_min, 240);
});

test('report card: a losing, super-fast trader gets D or F', () => {
  const c = gradeWallet(base({ round_trips_won: 1, round_trips_lost: 5, round_trips_total_sol: -0.9, round_trips: [trip(-60, 1), trip(-40, 1), trip(-30, 0), trip(-50, 1), trip(-20, 1), trip(10, 1)] }), NOW);
  assert.ok(['D', 'F'].includes(c.grade), c.grade);
  assert.equal(c.verdict, 'Not recommended to copy.');
  assert.ok(c.reasons.some((r) => /copies arrive too late/.test(r.text)));
});

test('report card: no Solana trades means "?" and a plain explanation; few finished trades caps the grade at C', () => {
  const none = gradeWallet(base({ trades_found: 0, looked_back_hours: 50 }), NOW);
  assert.equal(none.grade, '?');
  assert.match(none.verdict, /No Solana trades in the last 50 hours/);
  // No transactions at all: how far back is unknown, and the card never shows "the last ? hours".
  const empty = gradeWallet(base({ trades_found: 0, looked_back_hours: null }), NOW);
  assert.equal(empty.verdict, 'No recent Solana trades, so there is nothing to copy. They may trade on another chain, or not at the moment.');
  const few0 = gradeWallet(base({ looked_back_hours: null, round_trips_won: 2, round_trips_lost: 0, round_trips_total_sol: 2, round_trips: [trip(300, 600), trip(200, 400)] }), NOW);
  assert.equal(few0.verdict, "Can't grade yet: only 2 finished trades so far.");
  const few = gradeWallet(base({ round_trips_won: 2, round_trips_lost: 0, round_trips_total_sol: 2, round_trips: [trip(300, 600), trip(200, 400)] }), NOW);
  assert.equal(few.grade, '?');
  assert.equal(few.verdict, "Can't grade yet: only 2 finished trades in the last 30 h.");
  assert.equal(few.finished, 2);
  assert.ok(few.reasons.some((r) => /not enough yet/.test(r.text)));
  // One finished trade and nothing wrong: still "?", never a D just for having little data.
  const one = gradeWallet(base({ round_trips_won: 0, round_trips_lost: 1, round_trips_total_sol: -0.1, round_trips: [trip(-10, 3000)], last_trade: '2026-11-21T12:00:00Z' }), NOW);
  assert.equal(one.grade, '?');
  assert.equal(one.verdict, "Can't grade yet: only 1 finished trade in the last 30 h.");
  // Few trades but a real warning (flips in about a minute): graded, and capped at C at best.
  const fast = gradeWallet(base({ round_trips_won: 2, round_trips_lost: 0, round_trips_total_sol: 1, round_trips: [trip(40, 1), trip(30, 1)] }), NOW);
  assert.ok(['C', 'D', 'F'].includes(fast.grade), fast.grade);
  assert.ok(fast.reasons.some((r) => r.kind === 'bad' && /copies arrive too late/.test(r.text)));
  // Nothing finished and inactive for days: a real warning, so not "?".
  const idle = gradeWallet(base({ last_trade: '2026-11-15T12:00:00Z' }), NOW);
  assert.ok(['D', 'F'].includes(idle.grade), idle.grade);
  const stale = gradeWallet(base({ last_trade: '2026-11-15T12:00:00Z' }), NOW);
  assert.ok(stale.reasons.some((r) => /days ago/.test(r.text)));
});

test("report card: profit that stands on one coin is called out, and can't earn an A or B (0xsneakky's card)", () => {
  const tr = (token, result_pct, hold_min, profit_sol) => ({ token, result_pct, hold_min, profit_sol });
  const trips = [tr('$TA', 692.1, 180, 3.46), tr('$chego', -7.1, 8, -0.0355), tr('3tyW…pump', -14.5, 120, -0.0725), tr('$LEONIDA', -17.8, 780, -0.089), tr('$nma', -33.9, 120, -0.1695), tr('$FRANK', -64.9, 120, -0.3245)];
  const c = gradeWallet(base({ round_trips_won: 1, round_trips_lost: 5, round_trips_total_sol: 2.769, round_trips: trips }), NOW);
  assert.equal(c.grade, 'C');
  assert.equal(c.verdict, 'Mixed: their profit depends on rare big winners. Practice mode only, with a small size.');
  assert.equal(c.one_coin, true);
  assert.equal(c.median_result_pct, -16);
  assert.ok(c.reasons.some((r) => r.kind === 'bad' && r.text === "Most of the profit came from one coin ($TA +692%); without it they'd be down 0.691 SOL"));
  assert.ok(c.reasons.some((r) => r.kind === 'info' && r.text === 'Average +92% per coin, but the typical coin lost (-16%)'));
  assert.ok(!c.reasons.some((r) => r.kind === 'good' && /Average/.test(r.text)), 'a big average from one coin is not praised');
  // Even an otherwise excellent record is capped at C when one coin carries it.
  const lucky = gradeWallet(base({ round_trips_won: 3, round_trips_lost: 1, round_trips_total_sol: 4, round_trips: [tr('$BIG', 900, 300, 5), tr('$a', 5, 300, 0.01), tr('$b', 4, 300, 0.01), tr('$c', -60, 300, -1.02)] }), NOW);
  assert.equal(lucky.grade, 'C');
  // Profit spread over many coins: no warning.
  const steady = gradeWallet(base({ round_trips_won: 4, round_trips_lost: 1, round_trips_total_sol: 1.2, round_trips: [tr('$a', 80, 240, 0.4), tr('$b', 45, 300, 0.35), tr('$c', 30, 120, 0.3), tr('$d', 25, 600, 0.25), tr('$e', -20, 90, -0.1)] }), NOW);
  assert.ok(!steady.one_coin);
  assert.ok(['A', 'B'].includes(steady.grade));
});

test('report card: trades but none finished (a long holder) is "can\'t grade yet", not a D', () => {
  const c = gradeWallet(base({ buys: 4, sells: 3, looked_back_hours: 75.4, last_trade: '2026-11-21T12:00:00Z', sells_without_buy_in_window: 3 }), NOW);
  assert.equal(c.grade, '?');
  assert.equal(c.score, null);
  assert.equal(c.verdict, "Can't grade yet: no finished trades in the last 75.4 h.");
  assert.doesNotMatch(c.verdict, /Not recommended/);
  assert.ok(c.reasons.some((r) => r.text === 'Saw 4 buys and 3 sells, but no coin they both bought and sold'));
  assert.ok(c.reasons.some((r) => /3 sells were of coins bought before this window/.test(r.text)));
  assert.ok(c.reasons.some((r) => r.text === 'Last trade about 30 h ago'));
  const text = reportCardText(randomAddress(), { looked_back_hours: 75.4, report_card: c });
  assert.match(text, /⚪ Grade <b>\?<\/b>: Can't grade yet/);
});

test('report card text for Telegram: grade, reasons and the honesty line', () => {
  const r = { looked_back_hours: 30, report_card: gradeWallet(base({ round_trips_won: 3, round_trips_lost: 1, round_trips_total_sol: 0.4, round_trips: [trip(50, 200), trip(40, 100), trip(20, 90), trip(-10, 60)] }), NOW) };
  const text = reportCardText(randomAddress(), r);
  assert.match(text, /Report card/);
  assert.match(text, /Grade <b>[A-F]<\/b>/);
  assert.match(text, /Past results don't promise future ones/);
  assert.ok(!text.includes('\\n'), 'real line breaks, not backslash-n');
});

test('round trips know how long the trader held each coin', () => {
  const M = randomAddress();
  const t0 = 1_700_000_000;
  const r = roundTrips([{ t: t0, ev: { side: 'buy', mint: M, sizeSol: 1 } }, { t: t0 + 3600, ev: { side: 'sell', mint: M, solChange: 1.5, fraction: 1 } }], 200);
  assert.equal(r.list[0].hold_min, 60);
  assert.equal(r.list[0].result_pct, 50);
});

test('copy cost: average price gap and delay, overall and per wallet', () => {
  const t = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: { buySol: 0.1 } });
  const A = randomAddress();
  const B = randomAddress();
  t.state.wallets[A] = { name: 'fast' };
  t.state.wallets[B] = { name: 'slow' };
  const buy = (source, gapPct, lagSec) => t.state.history.push({ t: Date.now(), mode: 'practice', side: 'buy', mint: randomAddress(), sol: 0.1, source, gapPct, lagSec });
  buy(A, 1, 0.5);
  buy(A, 3, 1.5);
  buy(B, 10, 4);
  const c = dashView({ trader: t, startedAt: Date.now() }).copyCost;
  assert.equal(c.trades, 3);
  assert.ok(Math.abs(c.avgGapPct - 14 / 3) < 1e-9);
  assert.ok(Math.abs(c.avgLagSec - 2) < 1e-9);
  assert.ok(Math.abs(c.perTradeSol - 0.1 * (14 / 3) / 100) < 1e-9);
  assert.equal(c.wallets[0].name, 'slow', 'worst first');
  assert.equal(c.wallets[1].avgGapPct, 2);
});
