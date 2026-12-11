// Trader Intelligence: what the leaderboard shows, as text (the dashboard page and Telegram).
// No imports: it runs in the browser too. Unavailable figures say "unavailable", never 0.

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
export const UNAVAILABLE = 'unavailable';

export function sol(x, { signed = true } = {}) {
  if (!finite(x)) return UNAVAILABLE;
  const r = Math.round(x * 1e4) / 1e4;
  return `${signed && r > 0 ? '+' : ''}${r === 0 ? '0' : r.toString().replace('-', '−')} SOL`;
}

export function pct(x, { share = false, signed = false } = {}) {
  if (!finite(x)) return UNAVAILABLE;
  const v = Math.round((share ? x * 100 : x) * 10) / 10;
  return `${signed && v > 0 ? '+' : ''}${v.toString().replace('-', '−')}%`;
}

/** "▲2", "▼3", "=" or "new". */
export function rankMove(change) {
  if (!finite(change)) return 'new';
  return change > 0 ? `▲${change}` : change < 0 ? `▼${-change}` : '=';
}

export const LEADER_COLUMNS = ['Rank', 'Change', 'Trader', 'Score', 'Net observed', 'Net simulated (practice copies)', 'ROI', 'Max drawdown', 'Win rate', 'Finished', 'Copyability', 'Cost drag', 'Coverage', 'Status'];

/** One leaderboard row as display text, in LEADER_COLUMNS order. */
export function leaderRow(r) {
  const o = r.observed ?? {};
  const s = r.simulated ?? {};
  const status = [r.provisional ? 'provisional' : null, ...(r.flags ?? [])].filter(Boolean);
  return [
    String(r.rank),
    rankMove(r.rankChange),
    r.name ?? r.wallet,
    String(r.score),
    `${sol(o.netSol)}${o.netComplete === false ? ' (incomplete)' : ''}`,
    s.netSol == null ? 'no practice copies' : `${sol(s.netSol)}${s.netComplete === false ? ' (incomplete)' : ''}`,
    pct(o.roi, { share: true, signed: true }),
    pct(r.risk?.maxDrawdownPct),
    pct(o.winRate, { share: true }),
    String(o.finished ?? 0),
    pct(r.parts?.copyability, { share: true }),
    pct(o.costDragPct),
    pct(r.coverage, { share: true }),
    status.length ? status.join(', ') : 'copied',
  ];
}
