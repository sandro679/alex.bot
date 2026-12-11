// Trader Intelligence: the seven sheets of the Excel export. Observed (the trader's own trades) and
// simulated (the bot's practice copies) are separate columns, with "simulated" in every simulated
// heading. Only public wallet addresses appear: no file paths, keys or settings.

export const SHEETS = ['Leaderboard', 'Weekly Results', 'Trade History', 'Risk Analysis', 'Fees & Slippage', 'Portfolio Overview', 'Alerts'];
export const MAX_TRADE_ROWS = 50_000; // the most recent; a last row says how many were left out

const pct100 = (x) => (Number.isFinite(x) ? x * 100 : null);
const sim = (n) => (n == null ? 'no practice copies' : n);

function timeText(ms, tz) {
  if (!Number.isFinite(ms)) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

const col = (h, t = 'text') => ({ h, t });

/**
 * view: the leaderboard view (ranked, notRanked); traders: every copied trader's metrics;
 * weeks: [{ key, snap } | { key, corrupt }]; rows: ledger rows; names: wallet -> name;
 * portfolio: { columns, rows } | null; alerts: [{ t, w, rule, values, cleared }].
 */
export function exportSheets({ view, traders, weeks, rows, names, tz, portfolio = null, alerts = [] }) {
  const name = (w) => names.get(w) ?? '';
  const byWallet = new Map(traders.map((t) => [t.wallet, t]));

  const leaderboard = {
    name: 'Leaderboard',
    columns: [col('Rank', 'int'), col('Rank change', 'int'), col('Trader'), col('Wallet'), col('Score', 'num'), col('Net observed (SOL)', 'sol'), col('Net observed complete?'), col('Net simulated, practice copies (SOL)', 'sol'), col('ROI observed (%)', 'pct'), col('Max drawdown (%)', 'pct'), col('Win rate (%)', 'pct'), col('Finished trades', 'int'), col('Copyability (%)', 'pct'), col('Cost drag (%)', 'pct'), col('Coverage (%)', 'pct'), col('Provisional?'), col('Caps and flags'), col('Not ranked because')],
    rows: [
      ...view.ranked.map((r) => [r.rank, r.rankChange ?? 'new', r.name ?? '', r.wallet, r.score, r.observed.netSol, r.observed.netComplete, sim(r.simulated.netSol), pct100(r.observed.roi), r.risk.maxDrawdownPct, pct100(r.observed.winRate), r.observed.finished, pct100(r.parts?.copyability), r.observed.costDragPct, pct100(r.coverage), r.provisional, (r.flags ?? []).join(', '), '']),
      ...view.notRanked.map((n) => {
        const t = byWallet.get(n.wallet);
        return ['not ranked', '', n.name ?? '', n.wallet, '', t?.observed.netSol, t?.observed.netComplete, sim(t?.simulated.netSol), pct100(t?.observed.roi), t?.risk.maxDrawdownPct, pct100(t?.observed.winRate), t?.observed.finished ?? 0, '', t?.observed.costDragPct, pct100(t?.coverage), t?.risk.provisional ?? true, '', n.reason];
      }),
    ],
  };

  const weekly = {
    name: 'Weekly Results',
    columns: [col('Week'), col('Trader'), col('Wallet'), col('Net observed (SOL)', 'sol'), col('Net observed complete?'), col('Net simulated, practice copies (SOL)', 'sol'), col('Cost drag (SOL)', 'sol'), col('Trades', 'int'), col('Win rate (%)', 'pct'), col('Rank', 'int'), col('Rank change', 'int'), col('Coverage (%)', 'pct'), col('Week complete?'), col('Taken late?')],
    rows: weeks.flatMap(({ key, snap, corrupt }) =>
      corrupt || !snap
        ? [[key, 'damaged file: kept aside, not shown']]
        : snap.traders.map((t) => [key, t.name ?? '', t.wallet, t.observed.netSol, t.observed.netComplete, sim(t.simulated.netSol), t.observed.costDragSol, t.trades, pct100(t.observed.winRate), t.rank ?? 'none', t.rank == null ? '' : t.rankChange ?? 'new', pct100(t.coverage), t.complete, snap.late]),
    ),
  };

  const tradeRows = rows.filter((r) => r.k === 'swap' || r.k === 'bot');
  const cut = Math.max(0, tradeRows.length - MAX_TRADE_ROWS);
  const history = {
    name: 'Trade History',
    columns: [col('Time (UTC)'), col(`Time (${tz})`), col('Source'), col('Trader'), col('Wallet'), col('Mint'), col('Side'), col('Tokens (raw)'), col('SOL', 'sol'), col('Network fee (SOL)', 'sol'), col('Tip (SOL)', 'sol'), col('Simulated result (SOL)', 'sol'), col('Entry gap (%)', 'num'), col('Copy lag (s)', 'num'), col('Transaction ID')],
    rows: [
      ...tradeRows.slice(cut).map((r) =>
        r.k === 'swap'
          ? [timeText(r.t, 'UTC'), timeText(r.t, tz), 'observed', name(r.w), r.w, r.mint, r.side, r.amt == null ? '' : String(r.amt), r.sol, r.fee, r.tip, '', '', '', r.sig ?? '']
          : [timeText(r.t, 'UTC'), timeText(r.t, tz), 'simulated (practice copy)', name(r.w), r.w, r.mint, r.side, '', r.sol, '', '', r.side === 'sell' ? r.pnl : '', r.side === 'buy' ? r.gap : '', r.side === 'buy' ? r.lag : '', ''],
      ),
      ...(cut ? [[`${cut} older rows not included`]] : []),
    ],
  };

  const risk = {
    name: 'Risk Analysis',
    columns: [col('Trader'), col('Wallet'), col('Max drawdown (SOL)', 'sol'), col('Max drawdown (%)', 'pct'), col('Current drawdown (SOL)', 'sol'), col('Current drawdown (%)', 'pct'), col('Volatility (SOL/day)', 'sol'), col('Downside ratio', 'num'), col('Worst trade (SOL)', 'sol'), col('Worst day (SOL)', 'sol'), col('Loss streak', 'int'), col('Largest coin (% of held cost)', 'pct'), col('Top 3 coins (% of held cost)', 'pct'), col('Wipe-outs (% of finished)', 'pct'), col('Unpriced (% of held cost)', 'pct'), col('Too fast to copy (% of finished)', 'pct'), col('Median hold (min)', 'num'), col('Provisional?')],
    rows: traders.map((t) => {
      const k = t.risk;
      return [t.name ?? '', t.wallet, k.maxDrawdownSol, k.maxDrawdownPct, k.currentDrawdownSol, k.currentDrawdownPct, k.volatilitySol, k.downsideRatio, t.observed.worst?.resultSol ?? '', k.worstDaySol, k.lossStreak, pct100(k.concentrationTop1), pct100(k.concentrationTop3), pct100(k.wipeoutShare), pct100(k.unpricedShare), pct100(k.tooFastShare), k.medianHoldMin, k.provisional];
    }),
  };

  const fees = {
    name: 'Fees & Slippage',
    columns: [col('Trader'), col('Wallet'), col('Gross net observed (SOL)', 'sol'), col('Net observed (SOL)', 'sol'), col('Cost drag (SOL)', 'sol'), col('Cost drag (%)', 'pct'), col('Network fees (SOL)', 'sol'), col('Tips (SOL)', 'sol'), col('Simulated entry gap, median (%)', 'num'), col('Simulated entry gap, 90th percentile (%)', 'num'), col('Simulated copy lag, median (s)', 'num'), col('Simulated copy lag, 90th percentile (s)', 'num')],
    rows: traders.map((t) => [t.name ?? '', t.wallet, t.observed.grossNetSol, t.observed.netSol, t.observed.costDragSol, t.observed.costDragPct, t.observed.feesSol, t.observed.tipsSol, t.simulated.entryGapMedianPct, t.simulated.entryGapP90Pct, t.simulated.copyLagMedianSec, t.simulated.copyLagP90Sec]),
  };

  const overview = { name: 'Portfolio Overview', columns: [col('Figure'), col('This week'), col('Last 4 weeks')], rows: portfolio ? portfolioRows(portfolio, name) : [] };

  const alertSheet = {
    name: 'Alerts',
    columns: [col('Time (UTC)'), col(`Time (${tz})`), col('Trader'), col('Wallet'), col('Rule'), col('Values'), col('Cleared?')],
    rows: alerts.map((a) => [timeText(a.t, 'UTC'), timeText(a.t, tz), a.w == null ? 'the whole bot' : name(a.w), a.w ?? '', a.label ?? a.rule, a.values, a.cleared ? timeText(a.cleared, tz) : 'no']),
  };

  return [leaderboard, weekly, history, risk, fees, overview, alertSheet];
}

/** The Portfolio Overview rows: one figure per row, this week and the last 4 weeks. */
function portfolioRows({ week, month, diversification, incompleteWeeks }, name) {
  const row = (label, t, get) => [label, { v: get(week), t }, { v: get(month), t }];
  const wallets = [...new Set([...week.byTrader, ...month.byTrader].map((x) => x.w))];
  const contribution = (p, w) => p.byTrader.find((x) => x.w === w)?.realizedSol ?? 0;
  const div = diversification.tooEarly ? `too early (needs ${diversification.minWeeks} complete weeks)` : diversification.pairs.slice(0, 3).map((p) => `${name(p.a) || p.a} / ${name(p.b) || p.b}: ${Math.round(p.r * 100) / 100}`).join('; ');
  return [
    row('Realized, practice (SOL)', 'sol', (p) => p.realizedSol),
    row('Still held now, practice (SOL)', 'sol', (p) => p.unrealizedSol),
    row('Net, practice (SOL)', 'sol', (p) => p.netSol),
    row('Net complete?', 'text', (p) => p.netComplete),
    row('SOL deployed, practice', 'sol', (p) => p.deployedSol),
    row('Buys', 'int', (p) => p.buys),
    row('Sells', 'int', (p) => p.sells),
    row('Max drawdown (SOL)', 'sol', (p) => p.maxDrawdownSol),
    row('Current drawdown (SOL)', 'sol', (p) => p.currentDrawdownSol),
    row('Worst day (SOL)', 'sol', (p) => p.worstDaySol),
    row('Held cost now (SOL)', 'sol', (p) => p.openCostSol),
    row('Priced share of held cost (%)', 'pct', (p) => pct100(p.pricedShare)),
    row('Largest coin (% of held cost)', 'pct', (p) => pct100(p.largestCoinShare)),
    row('Coins held through 2+ traders', 'int', (p) => p.overlap.length),
    ['Fees and tips, practice', 'included in the practice results (not itemized)', 'included in the practice results (not itemized)'],
    ['Incomplete weeks (last 4)', incompleteWeeks.length ? incompleteWeeks.join(', ') : 'none', ''],
    ['Diversification (weekly results)', div, ''],
    ...wallets.map((w) => row(`Contribution: ${name(w) || w} (SOL)`, 'sol', (p) => contribution(p, w))),
  ];
}
