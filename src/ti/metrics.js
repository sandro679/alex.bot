// Trader Intelligence: one trader's figures over a period, from the ledger.
// Two forms, never added together:
//   observed  — the trader's own on-chain swaps (average cost, their fees and tips included);
//   simulated — the bot's own PRACTICE copies of that trader (paper trades at real quotes).
// Net is always after costs; unrealized is valued by a sell quote, or "unavailable" (null), never 0.

import { coinBooks, valueBooks } from '../accounting.js';
import { dayKey } from './time.js';

const DAY = 86_400_000;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

export function median(xs) {
  const v = xs.filter(finite).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = (v.length - 1) / 2;
  return (v[Math.floor(i)] + v[Math.ceil(i)]) / 2;
}

export function quantile(xs, q) {
  const v = xs.filter(finite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)];
}

const indexes = new WeakMap(); // rows -> Map(wallet -> that wallet's rows), built once per read
function rowsOf(rows, wallet) {
  let idx = indexes.get(rows);
  if (!idx) {
    idx = new Map();
    for (const r of rows) (idx.get(r.w) ?? idx.set(r.w, []).get(r.w)).push(r);
    indexes.set(rows, idx);
  }
  return idx.get(wallet) ?? [];
}

const swapsOf = (rows, wallet, to) =>
  rowsOf(rows, wallet).filter((r) => r.k === 'swap' && r.t <= to).map((r) => ({ t: r.t, side: r.side, mint: r.mint, amount: r.amt, sol: r.sol, fee: r.fee, tip: r.tip }));

/** The trader's coins still held at `to` (bought while watched): what to ask a sell quote for. */
export function openHoldings(rows, wallet, to = Infinity) {
  const { coins } = coinBooks(swapsOf(rows, wallet, to));
  return [...coins.values()]
    .filter((c) => !c.unknown && c.held > 0n)
    .sort((a, b) => b.costSol - a.costSol)
    .map((c) => ({ mint: c.mint, amount: c.held, costSol: c.costSol }));
}

/**
 * One trader over (from, to].
 *   quotes:      mint → SOL for the trader's held amount now (null/missing = unavailable)
 *   bot:         { positions: [{ mint, costSol, valueSol|null }] } the bot's open practice copies
 *   uStart / simUStart: unrealized at the start of the period (from an earlier snapshot); with
 *                `startKnown: false` the net is marked incomplete
 *   trackingStart: when watching this trader began (for "tracked days")
 *   copyLagSec:  the bot's copy delay; default: the median from the bot's own copies of this trader
 */
export function traderMetrics({ wallet, rows, from, to, quotes = new Map(), bot = null, tz = 'Asia/Tbilisi', uStart = 0, simUStart = 0, startKnown = true, trackingStart = from, copyLagSec = null }) {
  const inWindow = (t) => t > from && t <= to;
  const swaps = swapsOf(rows, wallet, to);
  const books = coinBooks(swaps);
  const v = valueBooks(books, quotes);
  const win = swaps.filter((s) => inWindow(s.t));

  // ---- observed
  let realized = 0;
  let deployed = 0;
  const finished = [];
  const sales = [];
  let unknownCoins = 0;
  for (const c of books.coins.values()) {
    if (c.unknown) {
      unknownCoins++;
      continue;
    }
    for (const s of c.sales) if (inWindow(s.t)) sales.push(s);
    for (const b of c.buyList) if (inWindow(b.t)) deployed += b.costSol;
    for (const f of c.finished) if (inWindow(f.closedAt)) finished.push(f);
  }
  sales.sort((a, b) => a.t - b.t);
  finished.sort((a, b) => a.closedAt - b.closedAt);
  for (const s of sales) realized += s.resultSol;
  const feesSol = win.reduce((n, s) => n + (finite(s.fee) ? s.fee : 0), 0);
  const tipsSol = win.reduce((n, s) => n + (finite(s.tip) ? s.tip : 0), 0);
  const volume = win.reduce((n, s) => n + (finite(s.sol) ? s.sol : 0), 0);
  const unrealized = v.unrealizedSol;
  const net = realized + (unrealized ?? 0) - uStart;
  const wins = finished.filter((f) => f.resultSol > 0).length;
  const losses = finished.filter((f) => f.resultSol < 0).length;
  const bySol = [...finished].sort((a, b) => b.resultSol - a.resultSol);
  const costDrag = feesSol + tipsSol; // gross − net: costs are inside the net figures, counted once
  const observed = {
    realizedSol: realized,
    unrealizedSol: unrealized,
    netSol: net,
    netComplete: v.netComplete && startKnown,
    grossNetSol: net + costDrag,
    costDragSol: costDrag,
    costDragPct: volume > 0 ? (costDrag / volume) * 100 : null,
    feesSol,
    tipsSol,
    deployedSol: deployed,
    volumeSol: volume,
    roi: deployed > 0 ? net / deployed : null,
    finished: finished.length,
    wins,
    losses,
    winRate: finished.length ? wins / finished.length : null,
    best: bySol[0] ?? null,
    worst: bySol.at(-1) ?? null,
    openPositions: v.openPositions,
    openCostSol: v.openCostSol,
    unavailable: v.unpricedCount,
    pricedShare: v.pricedShare,
    unknownCoins,
    unmatchedSells: books.unmatchedSells,
  };

  // ---- simulated (the bot's practice copies of this trader)
  const botRows = rowsOf(rows, wallet).filter((r) => r.k === 'bot' && inWindow(r.t));
  const botBuys = botRows.filter((r) => r.side === 'buy');
  const botSells = botRows.filter((r) => r.side === 'sell' && finite(r.pnl));
  const positions = bot?.positions ?? [];
  const pricedPos = positions.filter((p) => finite(p.valueSol));
  const simUnreal = positions.length && !pricedPos.length ? null : pricedPos.reduce((n, p) => n + p.valueSol - p.costSol, 0);
  const simRealized = botSells.reduce((n, r) => n + r.pnl, 0);
  const simDeployed = botBuys.reduce((n, r) => n + (finite(r.sol) ? r.sol : 0), 0);
  const simNet = simRealized + (simUnreal ?? 0) - simUStart;
  const lags = botBuys.map((r) => r.lag);
  const gaps = botBuys.map((r) => r.gap);
  const simulated = {
    realizedSol: simRealized,
    unrealizedSol: simUnreal,
    netSol: botRows.length || positions.length ? simNet : null,
    netComplete: pricedPos.length === positions.length,
    deployedSol: simDeployed,
    roi: simDeployed > 0 ? simNet / simDeployed : null,
    buys: botBuys.length,
    sales: botSells.length,
    wins: botSells.filter((r) => r.pnl > 0).length,
    openPositions: positions.length,
    entryGapMedianPct: median(gaps),
    entryGapP90Pct: quantile(gaps, 0.9),
    copyLagMedianSec: median(lags),
    copyLagP90Sec: quantile(lags, 0.9),
  };

  // ---- risk (net figures)
  // Equity from the start of the period: each realized sale, then the end with unrealized.
  const points = [];
  let cum = 0;
  for (const s of sales) points.push((cum += s.resultSol));
  points.push(net);
  let peak = 0;
  let maxDd = 0;
  for (const p of points) {
    peak = Math.max(peak, p);
    maxDd = Math.max(maxDd, peak - p);
  }
  const days = new Map();
  for (const s of sales) {
    const k = dayKey(s.t, tz);
    days.set(k, (days.get(k) ?? 0) + s.resultSol);
  }
  const dayResults = [...days.values()];
  const losingDays = dayResults.filter((x) => x < 0).reduce((n, x) => n - x, 0);
  const tracked = Math.max(0, (to - Math.max(from, trackingStart)) / DAY);
  let volatility = null;
  if (tracked >= 14 && dayResults.length) {
    const n = Math.max(1, Math.round(tracked));
    const mean = dayResults.reduce((a, b) => a + b, 0) / n;
    const sq = dayResults.reduce((a, b) => a + (b - mean) ** 2, 0) + (n - dayResults.length) * mean ** 2;
    volatility = Math.sqrt(sq / n);
  }
  let streak = 0;
  let lossStreak = 0;
  for (const f of finished) {
    streak = f.resultSol < 0 ? streak + 1 : 0;
    lossStreak = Math.max(lossStreak, streak);
  }
  const held = openHoldings(rows, wallet, to);
  const openCost = held.reduce((n, h) => n + h.costSol, 0);
  const lag = copyLagSec ?? simulated.copyLagMedianSec;
  const tooFast = lag != null && finished.length ? finished.filter((f) => f.closedAt - f.openedAt < 2 * lag * 1000).length / finished.length : null;
  const risk = {
    maxDrawdownSol: maxDd,
    maxDrawdownPct: deployed > 0 ? (maxDd / deployed) * 100 : null,
    currentDrawdownSol: peak - points.at(-1),
    currentDrawdownPct: deployed > 0 ? ((peak - points.at(-1)) / deployed) * 100 : null,
    worstDaySol: dayResults.length ? Math.min(...dayResults) : null,
    downsideRatio: losingDays > 0 ? Math.min(99, net / losingDays) : net > 0 ? 99 : null,
    volatilitySol: volatility,
    positiveDayShare: dayResults.length ? dayResults.filter((x) => x > 0).length / dayResults.length : null,
    lossStreak,
    wipeoutShare: finished.length ? finished.filter((f) => f.resultPct != null && f.resultPct <= -90).length / finished.length : null,
    concentrationTop1: openCost > 0 ? held[0].costSol / openCost : null,
    concentrationTop3: openCost > 0 ? held.slice(0, 3).reduce((n, h) => n + h.costSol, 0) / openCost : null,
    unpricedShare: 1 - v.pricedShare,
    tooFastShare: tooFast,
    medianHoldMin: median(finished.map((f) => (f.closedAt - f.openedAt) / 60_000)),
    provisional: tracked < 14 || finished.length < 5,
  };

  const buys = win.filter((s) => s.side === 'buy');
  const activity = {
    trades: win.length,
    tradesPerWeek: tracked > 0 ? (win.length / tracked) * 7 : null,
    activeDays: new Set(win.map((s) => dayKey(s.t, tz))).size,
    lastTradeAt: swaps.length ? swaps.at(-1).t : null,
    medianBuySol: median(buys.map((s) => s.sol)),
  };
  return { wallet, from, to, trackedDays: tracked, observed, simulated, risk, activity };
}
