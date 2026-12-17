// v4.9.0 rug shield replay on the bot's REAL practice trades (22 Nov - 18 Dec 2026): what each rule, and
// the defaults together, would have done. The numbers are pinned so a change to the rules shows up here.
// tools/replay/rug-replay.mjs prints the same table. A replay only removes buys: kept trades end as they
// really ended (the crash exit and the sleep notice are not in these numbers).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay, loadReplay, VARIANTS } from '../tools/replay/rug-replay.mjs';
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
