// Trader Intelligence: the leaderboard (at most 20 traders). Informational only: a rank never
// changes a buy size, a copied wallet, a pause or the mode, and never authorizes live trading.
// The score (0–100) is built from NET figures (after fees and tips), never from gross profit.

export const WEIGHTS = { return: 30, risk: 25, consistency: 15, copyability: 20, cost: 10 };
export const MAX_RANKED = 20;
export const MIN_FINISHED = 5;
export const MIN_DAYS = 14;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp01 = (x) => Math.min(1, Math.max(0, x));

/** Share of the other values below x (ties count half), 0–1; 0.5 when x is unknown or alone. */
function percentile(values, x) {
  if (!finite(x)) return 0.5;
  const others = values.filter(finite);
  if (others.length <= 1) return 0.5;
  let below = 0;
  let equal = -1; // x itself is in the list
  for (const v of others) {
    if (v < x) below++;
    else if (v === x) equal++;
  }
  return (below + equal / 2) / (others.length - 1);
}

/** How well a copier keeps up: simulated vs observed return, and trades not too fast to copy. */
function copyability(t) {
  const obs = t.observed?.roi;
  const sim = t.simulated?.roi;
  let ratio = 0.5; // no practice copies yet: unknown
  if ((t.simulated?.sales ?? 0) > 0 && finite(sim) && finite(obs)) ratio = obs > 0 ? clamp01(sim / obs) : sim > 0 ? 1 : 0;
  const fast = t.risk?.tooFastShare;
  return 0.5 * ratio + 0.5 * (finite(fast) ? 1 - clamp01(fast) : 0.5);
}

/**
 * traders: [{ wallet, name, trackedDays, coverage (0–1), observed, simulated, risk, consistency? }]
 * Returns { ranked: [...with rank, score, parts, provisional, flags], notRanked: [{ wallet, name, reason }] }.
 */
export function leaderboard(traders) {
  const notRanked = [];
  const eligible = [];
  for (const t of traders) {
    if (!((t.observed?.finished ?? 0) > 0)) notRanked.push({ wallet: t.wallet, name: t.name, reason: 'no finished trades in the last 30 days' });
    else eligible.push(t);
  }
  const col = (f) => eligible.map(f);
  const roi = col((t) => t.observed.roi);
  const dd = col((t) => (finite(t.risk?.maxDrawdownPct) ? -t.risk.maxDrawdownPct : null));
  const down = col((t) => t.risk?.downsideRatio);
  const cons = col((t) => t.consistency ?? t.risk?.positiveDayShare);
  const cost = col((t) => (finite(t.observed.costDragPct) ? -t.observed.costDragPct : null));
  const scored = eligible.map((t, i) => {
    const parts = {
      return: percentile(roi, roi[i]),
      risk: (percentile(dd, dd[i]) + percentile(down, down[i])) / 2,
      consistency: percentile(cons, cons[i]),
      copyability: copyability(t),
      cost: percentile(cost, cost[i]),
    };
    let score = Object.entries(WEIGHTS).reduce((n, [k, w]) => n + w * parts[k], 0);
    const flags = [];
    const capAt = (max, flag) => {
      flags.push(flag);
      score = Math.min(score, max);
    };
    if ((t.observed.pricedShare ?? 1) < 0.8) capAt(50, 'unpriced');
    if ((t.simulated?.sales ?? 0) > 0 && finite(t.simulated?.netSol) && t.simulated.netSol <= 0) capAt(40, 'not profitable to copy');
    if (finite(t.coverage) && t.coverage < 0.8) capAt(50, 'low coverage');
    const provisional = (t.observed.finished ?? 0) < MIN_FINISHED || (t.trackedDays ?? 0) < MIN_DAYS;
    return { ...t, score: Math.round(score * 10) / 10, parts, flags, provisional };
  });
  scored.sort(
    (a, b) =>
      a.provisional - b.provisional ||
      b.score - a.score ||
      (b.observed.finished ?? 0) - (a.observed.finished ?? 0) ||
      (a.risk?.maxDrawdownPct ?? Infinity) - (b.risk?.maxDrawdownPct ?? Infinity) ||
      String(a.wallet).localeCompare(String(b.wallet)),
  );
  const ranked = scored.slice(0, MAX_RANKED).map((t, i) => ({ ...t, rank: i + 1 }));
  for (const t of scored.slice(MAX_RANKED)) notRanked.push({ wallet: t.wallet, name: t.name, reason: `outside the top ${MAX_RANKED}` });
  return { ranked, notRanked };
}
