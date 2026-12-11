// Trader Intelligence: the practice portfolio, combined over all copied wallets, from the bot's own
// practice copies (ledger 'bot' rows) and its open practice positions. Realized (sold in the period),
// still held (open positions against their cost, now) and net are kept apart; a held coin with no
// price is unavailable, never 0.

import { dayKey } from './time.js';

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const fin = Number.isFinite;

/**
 * rows: ledger rows; positions: [{ w, mint, costSol, valueSol|null }] held now; the period is [from, to].
 */
export function portfolio({ rows, positions, from, to, tz }) {
  const bot = rows.filter((r) => r.k === 'bot' && r.t >= from && r.t <= to);
  const buys = bot.filter((r) => r.side === 'buy');
  const sells = bot.filter((r) => r.side === 'sell' && fin(r.pnl));
  const realized = sum(sells.map((r) => r.pnl));

  const openCost = sum(positions.map((p) => p.costSol ?? 0));
  const priced = positions.filter((p) => fin(p.valueSol));
  const pricedCost = sum(priced.map((p) => p.costSol ?? 0));
  const unrealized = positions.length && !priced.length ? null : sum(priced.map((p) => p.valueSol - (p.costSol ?? 0)));

  // Equity: realized day by day, then the end with what is still held.
  const byDay = new Map();
  for (const s of sells) byDay.set(dayKey(s.t, tz), (byDay.get(dayKey(s.t, tz)) ?? 0) + s.pnl);
  const dayResults = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  const points = [0];
  for (const v of dayResults) points.push(points.at(-1) + v);
  if (fin(unrealized)) points.push(points.at(-1) + unrealized);
  let peak = 0;
  let maxDd = 0;
  for (const p of points) {
    peak = Math.max(peak, p);
    maxDd = Math.max(maxDd, peak - p);
  }

  const traders = new Map();
  const add = (w) => traders.get(w) ?? traders.set(w, { w, realizedSol: 0, openCostSol: 0 }).get(w);
  for (const s of sells) add(s.w).realizedSol += s.pnl;
  for (const p of positions) add(p.w).openCostSol += p.costSol ?? 0;
  const absTotal = Math.abs(realized);
  const byTrader = [...traders.values()].map((t) => ({ ...t, sharePct: absTotal > 0 ? (t.realizedSol / absTotal) * 100 : null })).sort((a, b) => b.realizedSol - a.realizedSol || String(a.w).localeCompare(String(b.w)));

  const coins = new Map();
  for (const p of positions) {
    const c = coins.get(p.mint) ?? coins.set(p.mint, { mint: p.mint, openCostSol: 0, wallets: new Set() }).get(p.mint);
    c.openCostSol += p.costSol ?? 0;
    c.wallets.add(p.w);
  }
  const byCoin = [...coins.values()].map((c) => ({ mint: c.mint, openCostSol: c.openCostSol, traders: c.wallets.size })).sort((a, b) => b.openCostSol - a.openCostSol);

  return {
    from,
    to,
    realizedSol: realized,
    unrealizedSol: unrealized,
    netSol: realized + (unrealized ?? 0),
    netComplete: unrealized != null && priced.length === positions.length,
    deployedSol: sum(buys.map((r) => r.sol ?? 0)),
    buys: buys.length,
    sells: sells.length,
    maxDrawdownSol: maxDd,
    currentDrawdownSol: peak - points.at(-1),
    worstDaySol: dayResults.length ? Math.min(...dayResults) : null,
    openCostSol: openCost,
    pricedShare: openCost > 0 ? pricedCost / openCost : 1,
    largestCoinShare: openCost > 0 && byCoin.length ? byCoin[0].openCostSol / openCost : null,
    overlap: byCoin.filter((c) => c.traders > 1).map((c) => ({ mint: c.mint, traders: c.traders })),
    byTrader,
    byCoin,
  };
}

function pearson(xs, ys) {
  const n = xs.length;
  const mx = sum(xs) / n;
  const my = sum(ys) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/** Correlation of weekly simulated results between pairs of traders (complete weeks, ≥ 6 in common). */
export function correlations(snaps, minWeeks = 6) {
  const series = new Map(); // wallet -> Map(week -> net)
  for (const s of snaps) {
    for (const t of s.traders ?? []) {
      if (!t.complete || !fin(t.simulated?.netSol)) continue;
      (series.get(t.wallet) ?? series.set(t.wallet, new Map()).get(t.wallet)).set(s.week, t.simulated.netSol);
    }
  }
  const wallets = [...series.keys()].sort();
  const pairs = [];
  for (let i = 0; i < wallets.length; i++) {
    for (let j = i + 1; j < wallets.length; j++) {
      const a = series.get(wallets[i]);
      const b = series.get(wallets[j]);
      const weeks = [...a.keys()].filter((k) => b.has(k));
      if (weeks.length < minWeeks) continue;
      const r = pearson(weeks.map((k) => a.get(k)), weeks.map((k) => b.get(k)));
      if (r != null) pairs.push({ a: wallets[i], b: wallets[j], r, weeks: weeks.length });
    }
  }
  pairs.sort((x, y) => y.r - x.r);
  return { tooEarly: pairs.length === 0, minWeeks, pairs };
}
