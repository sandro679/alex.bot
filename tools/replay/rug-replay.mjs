// v4.9.0 rug shield replay: what the new buy rules would have done to the bot's real practice trades
// (22 Nov - 18 Dec 2026, test/fixtures/rug-replay-2026-12.json). Development tool: the bot never loads it.
//
//   node tools/replay/rug-replay.mjs            the table for the default settings and the variants
//
// Each copied buy is run through the same functions the bot uses (src/rug-guard.js): the wash-trade and
// bag checks on the trader's own buy transaction, the per-trader limits against the trades still open at
// that moment, and the circuit breaker (a trader is paused from the moment one of its kept trades closed
// at a rug-size loss). A skipped trade simply didn't happen; a kept trade ends exactly as it really ended.
// What a replay CANNOT show: the crash exit and the sleep notice change how a trade ends, and the price
// path between buy and sell was not recorded, so their effect is not in these numbers.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readTraderBuy, judgeTraderBuy, isRugLoss, RUG_DEFAULTS } from '../../src/rug-guard.js';

export const FIXTURE = fileURLToPath(new URL('../../test/fixtures/rug-replay-2026-12.json', import.meta.url));

export function loadReplay(file = FIXTURE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Replays every copied buy under settings `s` (RUG_DEFAULTS + overrides). Pure. Coins still open at
 * the end of the log count toward the per-trader limits while open; the profit numbers are for closed
 * trades only (`open` lists the open coins kept, with the SOL still in them).
 */
export function replay(rows, overrides = {}) {
  const s = { ...RUG_DEFAULTS, ...overrides };
  const all = rows.map((r) => ({ ...r, end: r.closedAt ?? Infinity })).sort((a, b) => a.boughtAt - b.boughtAt || a.id - b.id);
  const kept = [];
  const skipped = [];
  const pausedAt = new Map(); // trader -> time it was paused
  for (const r of all) {
    // The circuit breaker: kept trades that closed at a rug-size loss before this buy pause their trader.
    for (const k of kept) {
      if (k.end <= r.boughtAt && !pausedAt.has(k.trader) && Number(s.rugPauseLossPct) > 0 && isRugLoss(k.pnlSol, k.buySol, s)) pausedAt.set(k.trader, k.closedAt);
    }
    let why = null;
    let detail = null;
    if (pausedAt.has(r.trader) && pausedAt.get(r.trader) <= r.boughtAt) why = 'paused';
    if (!why && Number(s.rugGuard) !== 0) {
      const read = readTraderBuy(r.tx, r.traderAddress, r.mint);
      const v = judgeTraderBuy(read, { buySol: r.buySol, supply: r.supply != null ? BigInt(r.supply) : null, s });
      if (v.verdict !== 'passed') {
        why = v.kind ?? 'review';
        detail = v.reason;
      }
    }
    if (!why) {
      const open = kept.filter((k) => k.trader === r.trader && k.boughtAt <= r.boughtAt && k.end > r.boughtAt);
      if (s.traderMaxOpen > 0 && open.length >= s.traderMaxOpen) why = 'exposure';
      else if (s.traderMaxSol > 0 && open.reduce((x, k) => x + k.buySol, 0) + r.buySol > s.traderMaxSol + 1e-9) why = 'exposure';
    }
    if (why) skipped.push({ ...r, why, detail });
    else kept.push(r);
  }
  const closed = (a) => a.filter((r) => r.pnlSol != null);
  const sum = (a) => closed(a).reduce((x, r) => x + r.pnlSol, 0);
  const big = (r) => r.pnlSol != null && r.pnlSol / r.buySol <= -0.6;
  const byWhy = {};
  for (const x of closed(skipped)) {
    byWhy[x.why] ??= { n: 0, pnlSol: 0 };
    byWhy[x.why].n++;
    byWhy[x.why].pnlSol += x.pnlSol;
  }
  const openOf = (a) => a.filter((r) => r.pnlSol == null).map((r) => ({ id: r.id, trader: r.trader, symbol: r.symbol, buySol: r.buySol, why: r.why ?? null }));
  return {
    trades: closed(all).length,
    kept: closed(kept).length,
    keptWins: closed(kept).filter((r) => r.pnlSol >= 0).length,
    pnlSol: sum(kept),
    skipped: closed(skipped).length,
    skippedPnlSol: sum(skipped),
    bigLossesAvoided: skipped.filter(big).length,
    bigLossesTaken: kept.filter(big).length,
    byWhy,
    paused: [...pausedAt.keys()],
    keptIds: kept.map((r) => r.id),
    skippedRows: skipped,
    openKept: openOf(kept),
    openSkipped: openOf(skipped),
  };
}

/** Every rule on its own (the others off), then the defaults. */
export const VARIANTS = {
  'v4.8.1 (no rug shield)': { rugGuard: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0 },
  'wash trade check only': { bagMaxX: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0 },
  'top-up/bag check only (10x)': { washMaxPct: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0 },
  'per-trader limits only (3 / 1.5 SOL)': { rugGuard: 0, rugPauseLossPct: 0 },
  'circuit breaker only (-60%)': { rugGuard: 0, traderMaxOpen: 0, traderMaxSol: 0 },
  'v4.9.0 defaults (all of the above)': {},
};

function main() {
  const { rows, rugs } = loadReplay();
  const sol = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(4)}`;
  console.log('Rug shield replay: the bot\'s real practice trades, 22 Nov - 18 Dec 2026 (profit = closed trades)\n');
  for (const [name, o] of Object.entries(VARIANTS)) {
    const r = replay(rows, o);
    const why = Object.entries(r.byWhy).map(([k, v]) => `${k} ${v.n} (${sol(v.pnlSol)})`).join(', ');
    console.log(`${name}`);
    console.log(`  kept ${r.kept} of ${r.trades} (${r.keptWins} wins), result ${sol(r.pnlSol)} SOL; skipped ${r.skipped} that made ${sol(r.skippedPnlSol)} SOL${why ? `: ${why}` : ''}`);
    console.log(`  losses of 60% or more: ${r.bigLossesAvoided} avoided, ${r.bigLossesTaken} still taken${r.paused.length ? `; paused: ${r.paused.join(', ')}` : ''}`);
    const atRisk = (a) => a.reduce((x, o) => x + o.buySol, 0).toFixed(2);
    console.log(`  coins still open on 18 Dec: ${r.openKept.length} bought (${atRisk(r.openKept)} SOL in them)${r.openSkipped.length ? `, ${r.openSkipped.length} not bought (${r.openSkipped.map((o) => `${o.symbol} ${o.why}`).join(', ')})` : ''}`);
    const rugRows = rugs.map((id) => rows.find((x) => x.id === id));
    console.log(`  the two rugs of 18 Dec: ${rugRows.map((x) => `${x.symbol ?? x.mint.slice(0, 6)} ${r.keptIds.includes(x.id) ? `TAKEN (${sol(x.pnlSol)})` : `skipped (${r.skippedRows.find((y) => y.id === x.id)?.why})`}`).join(', ')}\n`);
  }
  console.log('Not in these numbers: the crash exit and the sleep notice change how a trade ENDS; the price path of each');
  console.log('trade was not recorded, so the replay keeps every kept trade\'s real ending.');
}

const run = (() => {
  try {
    return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (run) main();
