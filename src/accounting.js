// Step 3 (and Trader Intelligence): one accounting module for a wallet's trades.
// Average cost per coin, with the wallet's own network fee and tip in the cost; realized, unrealized
// and net kept apart; open positions counted; a coin without a price is "unavailable", never 0.
// Pure: no network, no files, no trading. It never decides a buy size or anything else.

import { accountKeys } from './parse.js';

/** Jito's published tip accounts: a transfer to one of them in a wallet's own transaction is a tip. */
export const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];
const TIP_SET = new Set(JITO_TIP_ACCOUNTS);

/** Left over after a sale: up to 3% of what was bought counts as sold (dust), as in the report card. */
const DUST = 3n;

const lamports = (x) => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : typeof x === 'string' && /^\d{1,20}$/.test(x) ? Number(x) : null);
function big(x) {
  if (typeof x === 'bigint') return x >= 0n ? x : 0n;
  if (typeof x === 'number') return Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : 0n;
  if (typeof x === 'string' && /^\d{1,40}$/.test(x)) return BigInt(x);
  return 0n;
}
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
/** part / whole as a number in [0, 1], exact enough for amounts beyond 2^53. */
const share = (part, whole) => (whole > 0n ? Number((part * 1_000_000_000n) / whole) / 1e9 : 0);

/**
 * The network fee (only when this wallet paid it, i.e. it is the fee payer) and Jito tips in that
 * transaction, in SOL. Someone else's transaction (a relayer paid) costs this wallet nothing here.
 */
export function txCosts(tx, owner) {
  const keys = accountKeys(tx);
  if (!owner || keys[0] !== owner) return { fee: 0, tip: 0 };
  const meta = tx?.meta ?? {};
  const fee = lamports(meta.fee);
  let tip = 0;
  const pre = Array.isArray(meta.preBalances) ? meta.preBalances : [];
  const post = Array.isArray(meta.postBalances) ? meta.postBalances : [];
  keys.forEach((k, i) => {
    if (!TIP_SET.has(k)) return;
    const a = lamports(pre[i]);
    const b = lamports(post[i]);
    if (a != null && b != null && b > a) tip += b - a;
  });
  return { fee: fee == null ? 0 : fee / 1e9, tip: tip / 1e9 };
}

/**
 * Builds the books from a wallet's trades, oldest first:
 *   { t, side: 'buy'|'sell', mint, amount (raw units), sol (SOL paid or received for the swap,
 *     tip included as the wallet's SOL change; null = unknown), fee?, tip? }
 * Per coin: held amount, remaining cost basis (with fees and tips) and the same without them (gross),
 * realized results, each sale and buy with its time (for results over a period), and each finished
 * trade (bought, then sold down to dust).
 */
export function coinBooks(trades) {
  const coins = new Map();
  let unmatchedSells = 0;
  const ordered = [...trades].sort((a, b) => num(a.t) - num(b.t));
  for (const tr of ordered) {
    const amount = big(tr.amount);
    const fee = Math.max(0, num(tr.fee));
    const tip = Math.max(0, num(tr.tip));
    const sol = typeof tr.sol === 'number' && Number.isFinite(tr.sol) ? Math.max(0, tr.sol) : null;
    let c = coins.get(tr.mint);
    if (tr.side === 'buy') {
      c ??= { mint: tr.mint, buys: 0, sells: 0, held: 0n, costSol: 0, grossCostSol: 0, realizedSol: 0, grossRealizedSol: 0, feesSol: 0, tipsSol: 0, excessSold: 0n, unknown: false, finished: [], sales: [], buyList: [], cycle: null, firstAt: tr.t, lastAt: tr.t };
      coins.set(tr.mint, c);
      c.buys++;
      c.lastAt = tr.t;
      c.feesSol += fee;
      c.tipsSol += tip;
      if (sol == null) c.unknown = true;
      const cost = (sol ?? 0) + fee;
      const gross = Math.max(0, (sol ?? 0) - tip);
      c.buyList.push({ t: tr.t, costSol: cost });
      c.cycle ??= { openedAt: tr.t, bought: 0n, cost: 0, realized: 0 };
      c.cycle.bought += amount;
      c.cycle.cost += cost;
      c.held += amount;
      c.costSol += cost;
      c.grossCostSol += gross;
      continue;
    }
    if (!c || c.held <= 0n) {
      // Sold coins bought before we were looking: what they cost is unknown.
      unmatchedSells++;
      continue;
    }
    c.sells++;
    c.lastAt = tr.t;
    c.feesSol += fee;
    c.tipsSol += tip;
    if (sol == null) c.unknown = true;
    // Only the part bought while we were looking counts, with its share of the proceeds.
    const sold = amount > c.held ? c.held : amount;
    if (amount > c.held) c.excessSold += amount - c.held;
    const part = amount > 0n ? share(sold, amount) : 0;
    const proceeds = ((sol ?? 0) - fee) * part;
    const grossProceeds = ((sol ?? 0) + tip) * part;
    let basisShare = share(sold, c.held);
    const left = c.held - sold;
    const closing = left * 100n <= c.cycle.bought * DUST;
    if (closing) basisShare = 1; // the dust left behind is written off with the sale
    const basis = c.costSol * basisShare;
    const grossBasis = c.grossCostSol * basisShare;
    const result = proceeds - basis;
    c.realizedSol += result;
    c.grossRealizedSol += grossProceeds - grossBasis;
    c.cycle.realized += result;
    c.sales.push({ t: tr.t, resultSol: result, grossResultSol: grossProceeds - grossBasis });
    c.costSol -= basis;
    c.grossCostSol -= grossBasis;
    c.held = closing ? 0n : left;
    if (closing) {
      c.costSol = 0;
      c.grossCostSol = 0;
      const { openedAt, cost, realized } = c.cycle;
      c.finished.push({ mint: c.mint, openedAt, closedAt: tr.t, costSol: cost, resultSol: realized, resultPct: cost > 0 ? (realized / cost) * 100 : null });
      c.cycle = null;
    }
  }
  return { coins, unmatchedSells };
}

/**
 * Values the books: `quotes` maps a mint to what its open amount sells for now in SOL (a sell quote,
 * slippage included), or null when there is no price. Coins with an unknown amount are left out and
 * counted. Returns realized, unrealized (priced coins only; null when no open coin is priced),
 * net (= realized + unrealized; `netComplete` false while any open coin is unavailable), the gross
 * figures (fees and tips set to 0), cost drag, and the coverage of open value.
 */
export function valueBooks(books, quotes = new Map()) {
  const out = {
    realizedSol: 0, grossRealizedSol: 0, unrealizedSol: 0, grossUnrealizedSol: 0,
    feesSol: 0, tipsSol: 0, finished: 0, wins: 0, losses: 0, trades: [],
    openPositions: 0, openCostSol: 0, pricedCostSol: 0, unpricedCostSol: 0, unpricedCount: 0, unpricedMints: [],
    unknownCoins: 0, unmatchedSells: books.unmatchedSells ?? 0,
  };
  let priced = 0;
  for (const c of books.coins.values()) {
    if (c.unknown) {
      out.unknownCoins++;
      continue;
    }
    out.realizedSol += c.realizedSol;
    out.grossRealizedSol += c.grossRealizedSol;
    out.feesSol += c.feesSol;
    out.tipsSol += c.tipsSol;
    for (const f of c.finished) {
      out.finished++;
      if (f.resultSol > 0) out.wins++;
      else if (f.resultSol < 0) out.losses++;
      out.trades.push(f);
    }
    if (c.held <= 0n) continue;
    out.openPositions++;
    out.openCostSol += c.costSol;
    const q = quotes.get(c.mint);
    if (typeof q === 'number' && Number.isFinite(q) && q >= 0) {
      priced++;
      out.pricedCostSol += c.costSol;
      out.unrealizedSol += q - c.costSol;
      out.grossUnrealizedSol += q - c.grossCostSol;
    } else {
      out.unpricedCount++;
      out.unpricedCostSol += c.costSol;
      out.unpricedMints.push(c.mint);
    }
  }
  if (out.openPositions && !priced) {
    out.unrealizedSol = null;
    out.grossUnrealizedSol = null;
  }
  out.pricedShare = !out.openPositions ? 1 : out.openCostSol > 0 ? out.pricedCostSol / out.openCostSol : priced / out.openPositions;
  out.netSol = out.realizedSol + (out.unrealizedSol ?? 0);
  out.grossNetSol = out.grossRealizedSol + (out.grossUnrealizedSol ?? 0);
  out.netComplete = out.unpricedCount === 0;
  out.costDragSol = out.grossNetSol - out.netSol;
  return out;
}

/**
 * How far a result can be trusted: 'low' under 5 finished trades or under 80% of open value priced;
 * 'high' with 8+ finished trades, everything priced and at most 2 unreadable transactions.
 */
export function confidence({ finished = 0, pricedShare = 1, unreadable = 0 }) {
  if (finished < 5 || pricedShare < 0.8) return 'low';
  if (finished < 8 || pricedShare < 1 || unreadable > 2) return 'medium';
  return 'high';
}
