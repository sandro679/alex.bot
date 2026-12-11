// Step 3: shared by the dashboard page and Telegram (no imports, runs in the browser too).

/**
 * Step 3: realized, still held and net on one line, kept apart; a held coin without a price is
 * "unavailable" (never 0). `m` is the report card's money part (check_wallet's accounting).
 */
export function moneyLine(m) {
  const s = (x) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.round(Math.abs(x) * 1e4) / 1e4}`;
  const coins = (k) => `${k} coin${k === 1 ? '' : 's'}`;
  const parts = [`Realized ${s(m.realized_sol)} SOL`];
  if (m.open_positions) {
    const priced = m.open_positions - (m.unavailable ?? 0);
    if (m.unrealized_sol == null) parts.push(`still held: ${coins(m.unavailable)} unavailable`);
    else parts.push(`still held ${s(m.unrealized_sol)} SOL on ${priced === m.open_positions ? '' : `${priced} of `}${coins(m.open_positions)}${m.unavailable ? ` (${m.unavailable} unavailable)` : ''}`);
  }
  parts.push(`net ${s(m.net_sol)} SOL${m.net_complete ? '' : ' (incomplete)'}`);
  return parts.join(' · ');
}

/**
 * v4.8.0: what the Money panel offers. Back to practice is always allowed; real money only when the
 * safety lock is known to be off (it is on in this version, so the panel shows it locked).
 */
export function moneyAction({ mode, liveLock } = {}) {
  if (mode === 'live') return 'back-to-practice';
  return liveLock === false ? 'go-live' : 'locked';
}
