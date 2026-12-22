// v4.11.0 leaderboard: ranks the traders the bot copies by the bot's OWN copy results (not by the
// trader's own trades). Display only: it reads the scorecards the bot already keeps and changes nothing.
// No imports, runs in the browser and in the tests.

export const FEW_TRADES = 5; // fewer finished coins than this: marked, a rank from them says little

const num = (x) => (Number.isFinite(x) ? x : 0);

/**
 * `wallets` as /api/state sends them ([{ address, name, score, paused, open }]; score = the current
 * mode's scorecard), `total` = the bot's closed profit in that mode. A finished coin counts as a win
 * at 0 or better, like everywhere else in the app. Coins still open are not in the profit.
 * Order: profit, then win rate, then more finished coins, then name.
 * Returns { ranked, waiting, sumSol, otherSol }: waiting = no sale yet; otherSol = the part of the
 * bot's total made by traders it no longer copies.
 */
export function rankCopied(wallets, total = null) {
  const rows = (wallets ?? []).map((w) => {
    const s = w.score ?? {};
    const wins = num(s.wins);
    const losses = num(s.losses);
    const closed = wins + losses;
    return {
      address: w.address,
      name: w.name,
      profitSol: num(s.realizedSol),
      wins,
      losses,
      closed,
      winRate: closed ? wins / closed : null,
      sells: num(s.sells),
      skipped: num(s.skipped),
      open: num(w.open),
      paused: !!w.paused,
      few: closed < FEW_TRADES,
    };
  });
  const byName = (a, b) => String(a.name).localeCompare(String(b.name)) || String(a.address).localeCompare(String(b.address));
  const ranked = rows
    .filter((r) => r.closed || r.sells)
    .sort((a, b) => b.profitSol - a.profitSol || (b.winRate ?? -1) - (a.winRate ?? -1) || b.closed - a.closed || byName(a, b))
    .map((r, i) => ({ rank: i + 1, ...r }));
  const waiting = rows.filter((r) => !(r.closed || r.sells)).sort((a, b) => b.open - a.open || byName(a, b));
  const sumSol = ranked.reduce((n, r) => n + r.profitSol, 0);
  return { ranked, waiting, sumSol, otherSol: Number.isFinite(total) ? total - sumSol : null };
}

/** "45%", or "–" before the first finished coin (never 0%). */
export const winRateText = (r) => (r.winRate == null ? '–' : `${Math.round(r.winRate * 100)}%`);
