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
//
// v4.9.5 "already up" rule (rebuyMaxRisePct): a coin is not bought a second time once its price was seen
// that much above our first buy. The prices the replay sees are the ones the bot sees: the price at each
// buy that gets as far as a quote (the trader's own price for that buy, in what it paid with: SOL, or
// dollars for USDC/USDT), and the price each earlier trade of the coin sold at. The best price while a
// trade was open was not recorded, so the bot itself sees more rises than this replay.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readTraderBuy, judgeTraderBuy, isRugLoss, RUG_DEFAULTS } from '../../src/rug-guard.js';

export const FIXTURE = fileURLToPath(new URL('../../test/fixtures/rug-replay-2026-12.json', import.meta.url));

const WSOL = 'So11111111111111111111111111111111111111112';
const USD = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);

/**
 * The trader's own price for a logged buy: what it paid per raw token, in what it paid with
 * ({ cur: 'sol' | 'usd', p }), or null when the transaction doesn't show it.
 */
export function buyPrice(r) {
  const read = readTraderBuy(r.tx, r.traderAddress, r.mint);
  if (!read) return null;
  const m = r.tx.meta;
  const held = (arr, pick) => (arr ?? []).filter((b) => b.owner === r.traderAddress && pick(b.mint)).reduce((x, b) => x + BigInt(b.uiTokenAmount.amount), 0n);
  const usd = held(m.preTokenBalances, (x) => USD.has(x)) - held(m.postTokenBalances, (x) => USD.has(x));
  if (usd > 0n) return { cur: 'usd', p: Number(usd) / 1e6 / Number(read.traderGot) };
  const keys = (r.tx.transaction?.message?.accountKeys ?? []).map((k) => (k && typeof k === 'object' ? k.pubkey : k));
  const i = keys.indexOf(r.traderAddress);
  let lamports = i >= 0 ? BigInt(m.preBalances[i]) - BigInt(m.postBalances[i]) : 0n;
  lamports += held(m.preTokenBalances, (x) => x === WSOL) - held(m.postTokenBalances, (x) => x === WSOL);
  return lamports > 0n ? { cur: 'sol', p: Number(lamports) / 1e9 / Number(read.traderGot) } : null;
}

export function loadReplay(file = FIXTURE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Replays every copied buy under settings `s` (RUG_DEFAULTS + overrides). Pure. Coins still open at
 * the end of the log count toward the per-trader limits while open; the profit numbers are for closed
 * trades only (`open` lists the open coins kept, with the SOL still in them).
 */
export function replay(rows, overrides = {}) {
  const { firstEntry: feList = [], ...rest } = overrides;
  const s = { ...RUG_DEFAULTS, ...rest };
  const all = rows.map((r) => ({ ...r, end: r.closedAt ?? Infinity })).sort((a, b) => a.boughtAt - b.boughtAt || a.id - b.id);
  const kept = [];
  const skipped = [];
  const pausedAt = new Map(); // trader -> time it was paused
  // v4.9.5 first-entry rule for the traders in `firstEntry` (as src/trader.js: firstEntryBlocks, maybeWinCap).
  // firstEntryWinCap 0 = no cap (the bot itself only allows 1 or 2).
  const fe = new Map(feList.map((name) => [name, { seen: new Set(), wins: 0, stoppedAt: null, counted: new Set() }]));
  const feBought = new Set();
  const cap = Number(s.firstEntryWinCap) || 0;
  // v4.9.5 "already up" rule: per coin, our first buy's price and the best price seen since (same currency).
  const riseCap = Number(s.rebuyMaxRisePct) > 0 ? 1 + Number(s.rebuyMaxRisePct) / 100 : null;
  const firstBuy = new Map(); // mint -> { cur, p, best }
  const see = (mint, q) => {
    const fb = firstBuy.get(mint);
    if (fb && q && q.cur === fb.cur && q.p / fb.p > fb.best) fb.best = q.p / fb.p;
  };
  for (const r of all) {
    // The circuit breaker: kept trades that closed at a rug-size loss before this buy pause their trader.
    for (const k of kept) {
      if (k.end <= r.boughtAt && !pausedAt.has(k.trader) && Number(s.rugPauseLossPct) > 0 && isRugLoss(k.pnlSol, k.buySol, s)) pausedAt.set(k.trader, k.closedAt);
    }
    // The win cap: first-entry trades that closed before this buy, in the order they closed.
    for (const k of kept.filter((x) => x.fe && x.end <= r.boughtAt && !fe.get(x.trader).counted.has(x.id)).sort((a, b) => a.end - b.end || a.id - b.id)) {
      const f = fe.get(k.trader);
      f.counted.add(k.id);
      if (k.pnlSol > 0) f.wins++;
      if (cap > 0 && f.wins >= cap && f.stoppedAt == null) f.stoppedAt = k.closedAt;
    }
    let why = null;
    let detail = null;
    const f = fe.get(r.trader);
    const seenBefore = f ? f.seen.has(r.mint) : null;
    f?.seen.add(r.mint);
    let first = false;
    if (pausedAt.has(r.trader) && pausedAt.get(r.trader) <= r.boughtAt) why = 'paused';
    if (!why && f?.stoppedAt != null) why = 'wincap';
    if (!why && feBought.has(r.mint) && !f) why = 'first-entry-done';
    const read = readTraderBuy(r.tx, r.traderAddress, r.mint);
    if (!why && f) {
      if (seenBefore || feBought.has(r.mint)) why = 'first-entry-repeat';
      else if (!read) why = 'first-entry-unreadable';
      else if (read.traderPre > 0n) why = 'first-entry-repeat';
      else first = true;
    }
    // The "already up" rule runs where the bot runs it: after the per-trader limits, at the quote, before
    // the rug shield's checks of the trader's buy. Earlier trades of the coin that sold count first.
    const exposureOk = (() => {
      const open = kept.filter((k) => k.trader === r.trader && k.boughtAt <= r.boughtAt && k.end > r.boughtAt);
      return !(s.traderMaxOpen > 0 && open.length >= s.traderMaxOpen) && !(s.traderMaxSol > 0 && open.reduce((x, k) => x + k.buySol, 0) + r.buySol > s.traderMaxSol + 1e-9);
    })();
    const price = buyPrice(r);
    if (!why && riseCap && firstBuy.has(r.mint) && exposureOk) {
      for (const k of kept.filter((x) => x.mint === r.mint && x.end <= r.boughtAt && x.pnlSol != null)) {
        const kp = buyPrice(k);
        if (kp) see(r.mint, { cur: kp.cur, p: kp.p * (1 + k.pnlSol / k.buySol) });
      }
      see(r.mint, price);
      const fb = firstBuy.get(r.mint);
      if (fb.best >= riseCap - 1e-12) {
        why = 'already-up';
        detail = `+${Math.round((fb.best - 1) * 100)}% from our first buy`;
      }
    }
    if (!why && Number(s.rugGuard) !== 0) {
      const rs = first ? { ...s, washMaxPct: 0, bagMaxX: 0, bagMaxSupplyPct: 0 } : s;
      const v = judgeTraderBuy(read, { buySol: r.buySol, supply: r.supply != null ? BigInt(r.supply) : null, s: rs });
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
    else {
      kept.push(first ? { ...r, fe: true } : r);
      if (first) feBought.add(r.mint);
      if (!firstBuy.has(r.mint) && price) firstBuy.set(r.mint, { cur: price.cur, p: price.p, best: 1 });
    }
  }
  // Wins of first-entry trades that closed after the last buy of the log.
  for (const k of kept.filter((x) => x.fe && x.end !== Infinity && !fe.get(x.trader).counted.has(x.id)).sort((a, b) => a.end - b.end || a.id - b.id)) {
    const f = fe.get(k.trader);
    f.counted.add(k.id);
    if (k.pnlSol > 0) f.wins++;
    if (cap > 0 && f.wins >= cap && f.stoppedAt == null) f.stoppedAt = k.closedAt;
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
    firstEntry: Object.fromEntries([...fe].map(([name, f]) => [name, { wins: f.wins, stoppedAt: f.stoppedAt }])),
  };
}

/** v4.9.0: every rule of the rug shield on its own (the others off), then its defaults (no v4.9.5 rules). */
export const VARIANTS = {
  'v4.8.1 (no rug shield)': { rugGuard: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0, rebuyMaxRisePct: 0 },
  'wash trade check only': { bagMaxX: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0, rebuyMaxRisePct: 0 },
  'top-up/bag check only (10x)': { washMaxPct: 0, traderMaxOpen: 0, traderMaxSol: 0, rugPauseLossPct: 0, rebuyMaxRisePct: 0 },
  'per-trader limits only (3 / 1.5 SOL)': { rugGuard: 0, rugPauseLossPct: 0, rebuyMaxRisePct: 0 },
  'circuit breaker only (-60%)': { rugGuard: 0, traderMaxOpen: 0, traderMaxSol: 0, rebuyMaxRisePct: 0 },
  'v4.9.0 defaults (all of the above)': { rebuyMaxRisePct: 0 },
};

/** v4.9.5: the "already up" rule (50%, the default) on its own and on top of v4.9.0. */
export const ALREADY_UP_VARIANTS = {
  'already up 50% only (no rug shield)': { ...VARIANTS['v4.8.1 (no rug shield)'], rebuyMaxRisePct: 50 },
  'v4.9.0 + already up 50%': { rebuyMaxRisePct: 50 },
};

/** v4.9.5 defaults (rug shield + "already up" 50%) plus the first-entry rule for wallet6, with each win cap. */
export const FIRST_ENTRY_VARIANTS = {
  'v4.9.5: defaults + first-entry rule for wallet6, stop after 2 wins': { firstEntry: ['wallet6'], firstEntryWinCap: 2 },
  'v4.9.5: defaults + first-entry rule for wallet6, stop after 1 win': { firstEntry: ['wallet6'], firstEntryWinCap: 1 },
};

function main() {
  const { rows, rugs } = loadReplay();
  const sol = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(4)}`;
  console.log('Rug shield replay: the bot\'s real practice trades, 22 Nov - 18 Dec 2026 (profit = closed trades)\n');
  for (const [name, o] of Object.entries({ ...VARIANTS, ...ALREADY_UP_VARIANTS, ...FIRST_ENTRY_VARIANTS })) {
    const r = replay(rows, o);
    const why = Object.entries(r.byWhy).map(([k, v]) => `${k} ${v.n} (${sol(v.pnlSol)})`).join(', ');
    console.log(`${name}`);
    console.log(`  kept ${r.kept} of ${r.trades} (${r.keptWins} wins), result ${sol(r.pnlSol)} SOL; skipped ${r.skipped} that made ${sol(r.skippedPnlSol)} SOL${why ? `: ${why}` : ''}`);
    console.log(`  losses of 60% or more: ${r.bigLossesAvoided} avoided, ${r.bigLossesTaken} still taken${r.paused.length ? `; paused: ${r.paused.join(', ')}` : ''}`);
    const up = r.skippedRows.filter((x) => x.why === 'already-up');
    if (up.length) console.log(`  already up: ${up.map((x) => `${x.symbol} #${x.id} ${sol(x.pnlSol ?? 0)} (${x.detail})`).join(', ')}`);
    for (const [who, f] of Object.entries(r.firstEntry)) console.log(`  first-entry rule: ${who} kept ${rows.filter((x) => x.trader === who && r.keptIds.includes(x.id)).map((x) => `${x.symbol} ${sol(x.pnlSol ?? 0)}`).join(', ') || 'nothing'}; ${f.wins} wins${f.stoppedAt ? `, stopped ${new Date(f.stoppedAt).toISOString().slice(0, 16)} UTC` : ''}`);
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
