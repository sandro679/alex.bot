// Formatting helpers for Telegram messages (HTML mode).

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '?');

export function fmtSol(n) {
  if (n == null || !Number.isFinite(n)) return '?';
  const a = Math.abs(n);
  if (a >= 100) return n.toFixed(1);
  if (a >= 1) return n.toFixed(3);
  return n.toFixed(4);
}

export function fmtSigned(n) {
  if (n == null || !Number.isFinite(n)) return '?';
  return (n >= 0 ? '+' : '') + fmtSol(n);
}

export function fmtToken(raw, decimals = 0) {
  const n = Number(BigInt(raw)) / 10 ** decimals;
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
  if (a === 0) return '0';
  return n.toPrecision(4);
}

export function pct(x) {
  if (x == null || !Number.isFinite(x)) return '?';
  return `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
}

export function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d`;
}

export const chartLink = (mint) => `https://dexscreener.com/solana/${mint}`;
export const txLink = (sig) => `https://solscan.io/tx/${sig}`;
export const accountLink = (addr) => `https://solscan.io/account/${addr}`;

export function tokenName(pos) {
  return pos?.symbol ? `$${esc(pos.symbol)}` : `<code>${short(pos?.mint)}</code>`;
}

export const modeLabel = (mode) => (mode === 'live' ? '💰 LIVE (real money)' : '🧪 PRACTICE (no real money)');
