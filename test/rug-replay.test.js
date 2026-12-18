// v4.9.0 rug shield replay on the bot's REAL practice trades (22 Nov - 18 Dec 2026): what each rule, and
// the defaults together, would have done. The numbers are pinned so a change to the rules shows up here.
// tools/replay/rug-replay.mjs prints the same table. A replay only removes buys: kept trades end as they
// really ended (the crash exit and the sleep notice are not in these numbers).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay, loadReplay, buyPrice, VARIANTS, ALREADY_UP_VARIANTS } from '../tools/replay/rug-replay.mjs';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import './helpers.js'; // the no-live tripwire check, as in every test file

const { rows, rugs } = loadReplay();
const r4 = (n) => Math.round(n * 10000) / 10000;
const run = (name) => replay(rows, VARIANTS[name]);

test('RP1 the log: 152 copied buys, 149 closed (53 wins, -1.6820 SOL), 3 still open; the two rugs of 18 Dec are TENEO and FOLIO from wallet6', () => {
  assert.equal(rows.length, 152);
  const base = run('v4.8.1 (no rug shield)');
  assert.deepEqual([base.trades, base.kept, base.keptWins, r4(base.pnlSol), base.bigLossesTaken], [149, 149, 53, -1.682, 6]);
  assert.equal(base.openKept.length, 3);
  assert.deepEqual(
    rugs.map((id) => rows.find((r) => r.id === id)).map((r) => [r.trader, r.symbol, r4(r.pnlSol)]),
    [
      ['wallet6', 'TENEO', -0.4827],
      ['wallet6', 'FOLIO', -0.4796],
    ],
  );
});

test('RP2 wash check alone: skips all 11 closed wallet6 trades (they made +0.0336 SOL together) and its 3 open coins; both rugs skipped', () => {
  const r = run('wash trade check only');
  assert.deepEqual([r.kept, r4(r.pnlSol), r.skipped, r4(r.skippedPnlSol), r.bigLossesAvoided], [138, -1.7156, 11, 0.0336, 4]);
  assert.ok(r.skippedRows.every((x) => x.trader === 'wallet6'), 'only wallet6, every one of its buys');
  assert.equal(rows.filter((x) => x.trader === 'wallet6').length, 14);
  assert.deepEqual(r.openSkipped.map((o) => o.symbol).sort(), ['CSM', 'VAR', 'XPAY']);
  for (const id of rugs) assert.ok(!r.keptIds.includes(id));
});

test('RP3 top-up check alone (10x): skips 48 trades that lost -1.6481 SOL together; result -0.0339 SOL', () => {
  const r = run('top-up/bag check only (10x)');
  assert.deepEqual([r.kept, r4(r.pnlSol), r.skipped, r4(r.skippedPnlSol), r.bigLossesAvoided, r.bigLossesTaken], [101, -0.0339, 48, -1.6481, 3, 3]);
});

test('RP4 per-trader limits alone: FOLIO is refused (wallet6 already had 4 coins open), TENEO is not; 5 trades skipped', () => {
  const r = run('per-trader limits only (3 / 1.5 SOL)');
  assert.deepEqual([r.kept, r4(r.pnlSol), r.skipped, r4(r.skippedPnlSol)], [144, -2.0462, 5, 0.3642]);
  const [teneo, folio] = rugs;
  assert.ok(r.keptIds.includes(teneo));
  assert.ok(!r.keptIds.includes(folio));
});

test('RP5 circuit breaker alone: pauses 3 traders; skips 27 trades that lost -1.1404 SOL; result -0.5415 SOL', () => {
  const r = run('circuit breaker only (-60%)');
  assert.deepEqual([r.kept, r4(r.pnlSol), r.skipped, r4(r.skippedPnlSol), r.bigLossesAvoided], [122, -0.5415, 27, -1.1404, 2]);
  assert.deepEqual(r.paused.sort(), ['T05', 'T09', 'wallet6']);
});

test('RP6 the v4.9.0 defaults: 78 of 149 kept, -1.0537 SOL instead of -1.6820; 5 of the 6 losses of 60% or more avoided; both rugs skipped', () => {
  const r = run('v4.9.0 defaults (all of the above)');
  assert.deepEqual([r.kept, r.keptWins, r4(r.pnlSol), r.skipped, r4(r.skippedPnlSol), r.bigLossesAvoided, r.bigLossesTaken], [78, 28, -1.0537, 71, -0.6283, 5, 1]);
  assert.deepEqual(Object.fromEntries(Object.entries(r.byWhy).map(([k, v]) => [k, [v.n, r4(v.pnlSol)]])), { bag: [40, -0.4924], paused: [20, -0.1695], wash: [11, 0.0336] });
  for (const id of rugs) assert.equal(r.skippedRows.find((x) => x.id === id)?.why, 'wash');
  assert.equal(r.openKept.length, 0, "none of wallet6's 3 open coins (1.5 SOL) would have been bought");
});

// v4.9.5 first-entry rule with a win cap for wallet6 (on top of the v4.9.5 defaults: the rug shield and
// the "already up" rule): only its first buy of each coin (the wash and top-up checks don't apply to it),
// never that coin again, and no more copies of it after N closed wins.
test('RP7 v4.9.5 defaults + first-entry rule for wallet6 (win cap 2): CSM and FOLIO are copied and win, then wallet6 is stopped; 80 kept, -0.9534 SOL', () => {
  const r = replay(rows, { firstEntry: ['wallet6'], firstEntryWinCap: 2 });
  assert.deepEqual([r.kept, r.keptWins, r4(r.pnlSol), r.bigLossesTaken], [80, 30, -0.9534, 1]);
  const w6 = rows.filter((x) => r.keptIds.includes(x.id) && x.trader === 'wallet6');
  assert.deepEqual(w6.map((x) => [x.id, x.symbol, r4(x.pnlSol)]), [[124, 'CSM', 0.0409], [127, 'FOLIO', 0.0594]]);
  const closeOf = (id) => rows.find((x) => x.id === id).closedAt;
  assert.deepEqual(r.firstEntry.wallet6, { wins: 2, stoppedAt: Math.max(closeOf(124), closeOf(127)) }, 'stopped when the 2nd win closed');
  for (const id of rugs) assert.ok(!r.keptIds.includes(id), 'both rugs skipped');
  assert.equal(r.openKept.length, 0);
  const why = (id) => r.skippedRows.find((x) => x.id === id)?.why;
  for (const id of [128, 129, 130]) assert.equal(why(id), 'first-entry-repeat', 'it already held these coins: not its first entry');
  for (const id of [136, 137, 140, 141, 144, 145, 146, 148, 150]) assert.equal(why(id), 'wincap', 'after its 2nd win (10:33 UTC) wallet6 is not copied');
  assert.deepEqual(Object.fromEntries(Object.entries(r.byWhy).map(([k, v]) => [k, [v.n, r4(v.pnlSol)]])), { bag: [39, -0.3874], 'already-up': [1, -0.105], paused: [20, -0.1695], 'first-entry-repeat': [3, 0.1204], wincap: [6, -0.187] });
  assert.equal(why(38), 'already-up', 'hCAT #38: the top-up check skipped it in v4.9.0; the "already up" rule comes first now');
});

test('RP8 win cap 1 gives the same here (both first entries were bought before either closed); with no cap the rule keeps the same 2 trades', () => {
  const one = replay(rows, { firstEntry: ['wallet6'], firstEntryWinCap: 1 });
  const none = replay(rows, { firstEntry: ['wallet6'], firstEntryWinCap: 0 });
  assert.deepEqual([one.kept, r4(one.pnlSol)], [80, -0.9534]);
  assert.deepEqual([none.kept, r4(none.pnlSol)], [80, -0.9534]);
  assert.equal(one.firstEntry.wallet6.wins, 2);
});

// v4.9.5 "already up" rule: a coin is not bought a second time once its price was 50% (the setting) above
// our first buy. The prices: the trader's own price for each buy, and the price each earlier trade sold at.
test('RP9 every buy is priced from the trader\'s own transaction: 100 paid in dollars (USDC/USDT), 52 in SOL', () => {
  const p = rows.map(buyPrice);
  assert.equal(p.filter((x) => !x).length, 0);
  assert.equal(p.filter((x) => x.cur === 'usd').length, 100);
  assert.equal(p.filter((x) => x.cur === 'sol').length, 52);
  // FOLIO: wallet6 paid 3.58 times its first price for the buy that was rugged
  const folio = rows.filter((x) => x.symbol === 'FOLIO').sort((a, b) => a.boughtAt - b.boughtAt).map(buyPrice);
  assert.deepEqual(folio.map((x) => Math.round((x.p / folio[0].p) * 100) / 100), [1, 1.22, 3.58]);
});

test('RP10 "already up" 50% alone (no rug shield): skips 6 repeat buys that lost -1.1006 SOL, both rugs among them; -0.5814 SOL instead of -1.6820', () => {
  const r = replay(rows, ALREADY_UP_VARIANTS['already up 50% only (no rug shield)']);
  assert.deepEqual([r.kept, r.keptWins, r4(r.pnlSol)], [143, 52, -0.5814]);
  const up = r.skippedRows.filter((x) => x.why === 'already-up');
  assert.deepEqual(up.map((x) => [x.id, x.symbol]), [[97, 'HUGH'], [100, 'HUGH'], [106, 'HUGH'], [107, 'HUGH'], [145, 'TENEO'], [148, 'FOLIO']]);
  assert.equal(r4(up.reduce((s, x) => s + x.pnlSol, 0)), -1.1006);
  assert.equal(up[0].detail, '+58% from our first buy');
  for (const id of rugs) assert.equal(up.find((x) => x.id === id)?.why, 'already-up');
});

test('RP11 on top of the v4.9.0 rug shield the rule changes nothing here (its one skip was already skipped); at 25% it would cost 0.0292 SOL', () => {
  const v490 = replay(rows, VARIANTS['v4.9.0 defaults (all of the above)']);
  const r = replay(rows, ALREADY_UP_VARIANTS['v4.9.0 + already up 50%']);
  assert.deepEqual(r.keptIds, v490.keptIds);
  assert.deepEqual([r.kept, r4(r.pnlSol)], [78, -1.0537]);
  assert.deepEqual(r.skippedRows.filter((x) => x.why === 'already-up').map((x) => x.id), [38]);
  assert.equal(v490.skippedRows.find((x) => x.id === 38).why, 'bag');
  const q = replay(rows, { rebuyMaxRisePct: 25 });
  assert.deepEqual([q.kept, r4(q.pnlSol), r4(q.pnlSol - v490.pnlSol)], [74, -1.0829, -0.0292]);
  assert.equal(RUG_DEFAULTS.rebuyMaxRisePct, 50);
});
