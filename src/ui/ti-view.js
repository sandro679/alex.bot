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

// ------------------------------------------------------------ the weekly report

export const WEEK_COLUMNS = ['Rank', 'Change', 'Trader', 'Net observed', 'Net simulated (practice copies)', 'vs last week', 'vs 4-week average', 'Finished', 'Win rate', 'Best trade', 'Worst trade', 'Max drawdown', 'Cost drag', 'Coverage', 'Complete'];

const netText = (n) => `${sol(n?.netSol)}${n?.netComplete === false ? ' (incomplete)' : ''}`;
const simText = (s) => (s?.netSol == null ? 'no practice copies' : `${sol(s.netSol)}${s.netComplete === false ? ' (incomplete)' : ''}`);

/** One trader's week as display text, in WEEK_COLUMNS order. */
export function weekRow(t) {
  const o = t.observed ?? {};
  const avg = t.vs4WeekAvg ?? {};
  return [
    t.rank == null ? '—' : String(t.rank),
    t.rank == null ? '—' : rankMove(t.rankChange),
    t.name ?? t.wallet,
    netText(o),
    simText(t.simulated),
    sol(t.vsLastWeek?.netSol),
    avg.avgSol == null ? UNAVAILABLE : `${sol(avg.diffSol)} (average of ${avg.weeks} week${avg.weeks === 1 ? '' : 's'}: ${sol(avg.avgSol)})`,
    String(o.finished ?? 0),
    pct(o.winRate, { share: true }),
    o.best ? sol(o.best.resultSol) : '—',
    o.worst ? sol(o.worst.resultSol) : '—',
    pct(t.risk?.maxDrawdownPct),
    pct(o.costDragPct),
    pct(t.coverage, { share: true }),
    t.complete ? 'complete' : 'incomplete',
  ];
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const shortWallet = (w) => `${String(w).slice(0, 4)}…${String(w).slice(-4)}`;
const dateText = (ms, tz) => new Date(ms).toLocaleDateString('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' });

/** The weekly Telegram summary (HTML): top 5, bottom 3, no buttons. Information only. */
export function weeklyText(snap) {
  const list = [...(snap.traders ?? [])].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (b.observed?.netSol ?? -Infinity) - (a.observed?.netSol ?? -Infinity));
  const line = (t, i) => `${t.rank ?? i + 1}. ${esc(t.name ?? shortWallet(t.wallet))}${t.rank != null ? ` ${rankMove(t.rankChange)}` : ''} · observed ${netText(t.observed)} · ${t.simulated?.netSol == null ? 'no practice copies' : `simulated ${simText(t.simulated)}`}`;
  const top = list.slice(0, 5);
  const bottomFrom = Math.max(top.length, list.length - 3);
  const out = [`📅 <b>Weekly report ${esc(snap.week)}</b> · practice, information only`];
  if (Number.isFinite(snap.from) && Number.isFinite(snap.to)) out.push(`${dateText(snap.from, snap.tz)} – ${dateText(snap.to - 1, snap.tz)}`);
  if (snap.late) out.push('⚠️ The bot was off at the cut-off, so coins still held are unavailable and no ranks were frozen.');
  const incomplete = list.filter((t) => !t.complete).length;
  if (incomplete) out.push(`⚠️ Incomplete for ${incomplete} trader${incomplete === 1 ? '' : 's'}: the bot wasn't watching the whole week. Nothing is filled in.`);
  const alerts = list.reduce((n, t) => n + (t.alerts?.length ?? 0), 0) + (snap.botAlerts?.length ?? 0);
  if (alerts) out.push(`⚠️ ${alerts} alert${alerts === 1 ? '' : 's'} this week (details on the dashboard).`);
  const p = snap.portfolio;
  if (p) out.push(`Practice portfolio: realized ${sol(p.realizedSol)} · still held ${sol(p.unrealizedSol)} · net ${netText({ netSol: p.netSol, netComplete: p.netComplete })}`);
  if (!list.length) out.push('', 'No copied traders this week.');
  else {
    out.push('', '<b>Top 5</b>', ...top.map((t, i) => line(t, i)));
    if (bottomFrom < list.length) out.push('', '<b>Bottom 3</b>', ...list.slice(bottomFrom).map((t, i) => line(t, bottomFrom + i)));
  }
  out.push('', 'Rankings never change buy sizes, copied wallets or the mode. Details: dashboard → 🏆 Traders.');
  return out.join('\n');
}

/** New alerts for Telegram (HTML, no buttons). { alerts: [{ name, w, label, rule, values }], more } */
export function alertsText({ alerts = [], more = 0 }) {
  const who = (a) => (a.w == null && a.name == null ? 'the bot' : esc(a.name ?? shortWallet(a.w)));
  const out = ['⚠️ <b>Trader alerts</b> · information only', ...alerts.map((a) => `• ${who(a)} — ${esc(a.label ?? a.rule)}: ${esc(a.values ?? '')}`)];
  if (more) out.push(`${more} more on the dashboard.`);
  out.push('Alerts never change copying, buy sizes or the mode. Details: dashboard → 🏆 Traders → Alerts.');
  return out.join('\n');
}

/** The portfolio as [figure, this week, last 4 weeks] text rows, for the dashboard. */
export function portfolioTable({ week, month }) {
  const row = (label, get) => [label, get(week), get(month)];
  return [
    row('Realized (practice)', (p) => sol(p.realizedSol)),
    row('Still held now (practice)', (p) => sol(p.unrealizedSol)),
    row('Net (practice)', (p) => netText({ netSol: p.netSol, netComplete: p.netComplete })),
    row('SOL deployed', (p) => sol(p.deployedSol, { signed: false })),
    row('Buys / sells', (p) => `${p.buys} / ${p.sells}`),
    row('Max drawdown', (p) => sol(p.maxDrawdownSol, { signed: false })),
    row('Current drawdown', (p) => sol(p.currentDrawdownSol, { signed: false })),
    row('Worst day', (p) => (p.worstDaySol == null ? '—' : sol(p.worstDaySol))),
    row('Held cost now', (p) => sol(p.openCostSol, { signed: false })),
    row('Priced share of held cost', (p) => pct(p.pricedShare, { share: true })),
    row('Largest coin (share of held cost)', (p) => (p.largestCoinShare == null ? '—' : pct(p.largestCoinShare, { share: true }))),
    row('Coins held through 2+ traders', (p) => String(p.overlap.length)),
  ];
}
