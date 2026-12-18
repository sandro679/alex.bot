// v4.9.0 rug protection: pure rules (no network, no state). trader.js runs them and keeps the records.
//
// What happened on 17-18 Dec 2026 (wallet6, 9Mgw…8HT2): every "buy" it made was a wash trade. Inside
// the same transaction another wallet SOLD the same coin to it, so the price hardly moved but copy
// bots saw a "good trader buying". Before its later buys wallet6 already held 15M+ tokens it never
// bought where the bot could see. Then the group dumped: one transaction sold three wallets' bags at
// once, and the copy sold at -96%. No stop-loss can help once the price falls 96% in one block, so the
// main defence is not to buy such coins, and to stop copying a trader the moment one of its coins
// collapses. The checks:
//
//   1. Wash trade:  a regular wallet (not a pool) sold the same coin inside the trader's buy.
//   2. Top-up/bag:  before this buy the trader already held many times more of the coin than it is
//                   buying (a top-up late in its trade), or more than a set share of all tokens.
//   3. Pool depth:  the pool the trader bought from holds too little SOL for our buy (off by default).
//   4. Exposure:    at most N open coins and M SOL from one trader at a time.
//   5. Crash exit:  a position that fell by a set share between two price checks is sold at once.
//   6. Circuit breaker: a crash, or a coin closed at a big loss, pauses its trader at once and (if on)
//                   sells the trader's other open coins.
//   7. RugCheck:    an optional outside opinion; only "danger" risks block, a failed answer never does.
//
// Every threshold has a setting (src/config.js, group 'rug'). Each check returns its result for the
// records, so a skip always says which check and which numbers.

import { decode } from './base58.js';
import { SOL_MINT, accountKeys } from './parse.js';

// ---------------------------------------------------------------- ed25519 "is this a real wallet?"

// A Solana address is either a public key on the ed25519 curve (a wallet someone holds the key of) or a
// program-derived address OFF the curve (pools, vaults, bonding curves). Checked as Solana does it:
// the 32 bytes decompress to a curve point. Pure BigInt maths, about 0.3 ms per address.
const P = 2n ** 255n - 19n;
const modp = (a) => ((a % P) + P) % P;
function powmod(b, e) {
  let r = 1n;
  b = modp(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
const D = modp(-121665n * powmod(121666n, P - 2n));

/** True when `address` (base58) is on the ed25519 curve, i.e. a normal wallet, not a program address. */
export function isOnCurve(address) {
  let bytes;
  try {
    bytes = decode(address);
  } catch {
    return false;
  }
  if (!bytes || bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y = modp(y);
  const y2 = (y * y) % P;
  const u = modp(y2 - 1n);
  const v = modp(D * y2 + 1n);
  if (v === 0n) return false;
  const x2 = (u * powmod(v, P - 2n)) % P;
  if (x2 === 0n) return true;
  return powmod(x2, (P - 1n) / 2n) === 1n; // a square: the point exists
}

const curveCache = new Map();
/** isOnCurve with a small memory (the same pools and wallets come up again and again). */
export function isWallet(address) {
  if (typeof address !== 'string') return false;
  let v = curveCache.get(address);
  if (v === undefined) {
    v = isOnCurve(address);
    curveCache.set(address, v);
    if (curveCache.size > 5000) curveCache.delete(curveCache.keys().next().value);
  }
  return v;
}

// ---------------------------------------------------------------- reading the trader's buy

const list = (x) => (Array.isArray(x) ? x : []);
function raw(x) {
  if (typeof x === 'string' && /^\d{1,40}$/.test(x)) return BigInt(x);
  if (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0) return BigInt(x);
  return 0n;
}

/** Per owner and mint: { pre, post } raw amounts summed over their token accounts. */
function tokenMoves(meta) {
  const m = new Map();
  for (const [arr, field] of [[meta?.preTokenBalances, 'pre'], [meta?.postTokenBalances, 'post']]) {
    for (const b of list(arr)) {
      if (!b || typeof b.owner !== 'string' || typeof b.mint !== 'string') continue;
      const k = `${b.owner}|${b.mint}`;
      const e = m.get(k) ?? { owner: b.owner, mint: b.mint, pre: 0n, post: 0n, decimals: Number(b.uiTokenAmount?.decimals) || 0 };
      e[field] += raw(b.uiTokenAmount?.amount);
      m.set(k, e);
    }
  }
  return m;
}

/**
 * What the trader's own buy transaction shows about the coin and the people around it (pure).
 * Returns null when the transaction doesn't show the trader receiving `mint`.
 *   traderGot / traderPre    raw tokens received, and held before
 *   counterSold              raw tokens that other REAL wallets sold inside the same transaction
 *   counterSellers           those wallets (address, sold, whether they signed)
 *   pool                     the program-owned account that gave out the most tokens, with its SOL
 *                            (native or wrapped) after the trade, when it can be seen: { owner, sol }
 *   signers                  every signer of the transaction
 */
export function readTraderBuy(tx, owner, mint) {
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const moves = tokenMoves(meta);
  const me = moves.get(`${owner}|${mint}`);
  if (!me || !(me.post > me.pre)) return null;
  const traderGot = me.post - me.pre;
  const msgKeys = list(tx?.transaction?.message?.accountKeys);
  const signers = msgKeys.filter((k) => k && typeof k === 'object' && k.signer).map((k) => k.pubkey);
  if (!signers.length && typeof msgKeys[0] === 'string') signers.push(msgKeys[0]);

  const counterSellers = [];
  let pool = null;
  for (const e of moves.values()) {
    if (e.mint !== mint || e.owner === owner || !(e.pre > e.post)) continue;
    const sold = e.pre - e.post;
    if (isWallet(e.owner)) counterSellers.push({ address: e.owner, sold, signed: signers.includes(e.owner) });
    else if (!pool || sold > pool.gave) pool = { owner: e.owner, gave: sold };
  }
  const counterSold = counterSellers.reduce((s, c) => s + c.sold, 0n);

  // The pool's SOL after the trade: its wrapped SOL account, or (bonding curves) its own lamports.
  if (pool) {
    const w = moves.get(`${pool.owner}|${SOL_MINT}`);
    let lamports = w ? w.post : null;
    if (lamports == null) {
      const i = accountKeys(tx).indexOf(pool.owner);
      if (i >= 0) lamports = raw(list(meta.postBalances)[i]);
    }
    pool.sol = lamports != null ? Number(lamports) / 1e9 : null;
    pool.tokensAfter = moves.get(`${pool.owner}|${mint}`)?.post ?? null;
  }
  return { traderGot, traderPre: me.pre, counterSold, counterSellers, pool, signers, decimals: me.decimals };
}

// ---------------------------------------------------------------- the pre-buy verdict

// The defaults, chosen from the replay of the 149 closed practice trades logged 22 Nov – 18 Dec 2026
// (the replay script in the repository prints the numbers; test/rug-replay.test.js pins them).
export const RUG_DEFAULTS = Object.freeze({
  rugGuard: 1, // 1 = on, 0 = off (all the buy checks below)
  washMaxPct: 25, // block if other real wallets sold more than this % of what the trader got, in the same tx
  bagMaxX: 10, // block if the trader already held more than this many times what it is buying now (a top-up)
  bagMaxSupplyPct: 0, // ... or more than this % of all tokens (off: it skipped winners as often as losers)
  minPoolSol: 0, // block if the pool the trader bought from holds less SOL than this (off: no signal in the replay)
  maxPoolSharePct: 0, // block if our buy is more than this % of that pool's SOL (off)
  traderMaxOpen: 3, // at most this many open coins copied from one trader (0 = off)
  traderMaxSol: 1.5, // at most this much SOL open in coins from one trader (0 = off)
  crashExitPct: 40, // sell at once if a coin fell this much since the last price check (0 = off)
  rugPauseLossPct: 60, // pause a trader when one of its coins closes at this loss or worse (0 = off)
  rugSellOthers: 1, // ... and sell the trader's other open coins (1 = on)
  rugcheck: 1, // also ask RugCheck (api.rugcheck.xyz); only its "danger" risks block, a slow or failed answer doesn't
  keepAwake: 1, // the app window holds a screen wake lock (browser standard), so the PC does not idle-sleep
  // v4.9.5 first-entry rule (turned on per wallet with /firstentry NAME): stop copying that wallet after
  // this many closed wins, until you turn it back on (1 or 2).
  firstEntryWinCap: 2,
  // v4.9.5 "already up" rule, for every trader: don't buy a coin a second time once its price was this %
  // above our first buy of it (seen while we held it, at our sale, or in the quote for a new buy). 0 = off.
  rebuyMaxRisePct: 50,
});

const pctOf = (part, whole) => (whole > 0n ? Number((part * 10000n) / whole) / 100 : 0);

/**
 * The pre-buy rug verdict from the trader's own transaction (pure). `read` is readTraderBuy's result
 * (null = couldn't be read), `buySol` our buy, `supply` the coin's total raw supply (null = unknown).
 * Returns { verdict: 'passed' | 'blocked' | 'review', reason?, checks } like the scam filter.
 */
export function judgeTraderBuy(read, { buySol, supply = null, s = RUG_DEFAULTS } = {}) {
  const checks = {};
  if (!read) return { verdict: 'review', reason: "the trader's buy couldn't be read for the rug checks", checks: { trade: 'unreadable' } };
  // 1. Wash trade.
  const washPct = pctOf(read.counterSold, read.traderGot);
  checks.wash = read.counterSold > 0n ? `${Math.round(washPct)}% sold by ${read.counterSellers.length} other wallet${read.counterSellers.length === 1 ? '' : 's'}` : 'none';
  if (s.washMaxPct > 0 && washPct > s.washMaxPct) {
    const who = read.counterSellers[0]?.address ?? '?';
    return {
      verdict: 'blocked',
      reason: `wash trade: in the same transaction another wallet (${who.slice(0, 4)}…${who.slice(-4)}) sold ${Math.round(washPct)}% of what the trader "bought", so the buy is staged to lure copy bots`,
      checks,
      kind: 'wash',
    };
  }
  // 2. Hidden bag.
  const bagX = read.traderGot > 0n ? Number((read.traderPre * 100n) / read.traderGot) / 100 : 0;
  const bagSupplyPct = supply && supply > 0n ? pctOf(read.traderPre, supply) : null;
  checks.bag = read.traderPre > 0n ? `held ${bagX.toFixed(1)}× this buy before${bagSupplyPct != null ? ` (${bagSupplyPct.toFixed(2)}% of all tokens)` : ''}` : 'none';
  if (s.bagMaxX > 0 && bagX > s.bagMaxX) {
    return { verdict: 'blocked', reason: `hidden bag: the trader already held ${bagX.toFixed(1)}× more of this coin than it is buying now (they can dump it on copiers)`, checks, kind: 'bag' };
  }
  if (s.bagMaxSupplyPct > 0 && bagSupplyPct != null && bagSupplyPct > s.bagMaxSupplyPct) {
    return { verdict: 'blocked', reason: `hidden bag: the trader already held ${bagSupplyPct.toFixed(2)}% of all tokens before buying (an insider-size bag)`, checks, kind: 'bag' };
  }
  // 3. Pool depth (only when the pool can be seen in the trader's transaction).
  const poolSol = read.pool?.sol;
  checks.pool = poolSol != null ? `${poolSol.toFixed(1)} SOL` : 'not seen';
  if (poolSol != null) {
    if (s.minPoolSol > 0 && poolSol < s.minPoolSol) return { verdict: 'blocked', reason: `thin pool: it holds only ${poolSol.toFixed(1)} SOL (your minimum is ${s.minPoolSol})`, checks, kind: 'pool' };
    const share = (buySol / poolSol) * 100;
    if (s.maxPoolSharePct > 0 && buySol > 0 && share > s.maxPoolSharePct) {
      return { verdict: 'blocked', reason: `thin pool: our ${buySol} SOL would be ${share.toFixed(1)}% of its ${poolSol.toFixed(1)} SOL (your maximum is ${s.maxPoolSharePct}%)`, checks, kind: 'pool' };
    }
  }
  return { verdict: 'passed', checks };
}

/**
 * Exposure to one trader (pure): `open` is the list of open positions. Returns null when the buy may
 * go ahead, or the reason it may not.
 */
export function exposureBlock(open, owner, buySol, s = RUG_DEFAULTS) {
  const mine = list(open).filter((p) => p?.source === owner);
  if (s.traderMaxOpen > 0 && mine.length >= s.traderMaxOpen) return `already ${mine.length} open coin${mine.length === 1 ? '' : 's'} from this trader (your maximum is ${s.traderMaxOpen})`;
  const sol = mine.reduce((sum, p) => sum + (Number(p.costSol) || 0), 0);
  if (s.traderMaxSol > 0 && sol + buySol > s.traderMaxSol + 1e-9) return `${sol.toFixed(2)} SOL already open in this trader's coins; ${buySol} more would pass your maximum of ${s.traderMaxSol} SOL`;
  return null;
}

/**
 * Crash exit (pure): the value fell by `crashExitPct` or more since the previous price check
 * (`prevValue`; before the first check, since the buy: its cost). A slow slide is the stop-loss's job;
 * this is the sudden fall of a rug (or a fall that happened while the computer slept).
 */
export function crashed(pos, value, prevValue, s = RUG_DEFAULTS) {
  const lim = Number(s.crashExitPct) / 100;
  if (!(lim > 0) || value == null || !Number.isFinite(value) || !(pos?.costSol > 0)) return null;
  const prev = prevValue > 0 ? prevValue : pos.costSol;
  const fromPrev = value / prev - 1;
  const fromCost = value / pos.costSol - 1;
  if (fromPrev <= -lim) return { fromPrev, fromCost, why: `fell ${Math.round(-fromPrev * 100)}% since the last price check` };
  return null;
}

/** A closed loss this bad counts as a rug for the circuit breaker (pure). `pnl` and `cost` in SOL. */
export function isRugLoss(pnl, cost, s = RUG_DEFAULTS) {
  const lim = Number(s.rugPauseLossPct) / 100;
  return lim > 0 && cost > 0 && pnl / cost <= -lim;
}

// ---------------------------------------------------------------- RugCheck (optional, fails open)

/** RugCheck risks that block a copy (level "danger" only). Anything else is shown but never blocks. */
export const RUGCHECK_BLOCKING = [
  /large amount of lp unlocked/i,
  /top 10 holders high ownership/i,
  /single holder ownership/i,
  /high ownership/i,
  /creator.*rug/i,
  /freeze authority/i,
  /mint authority/i,
  /copycat/i,
];

/**
 * RugCheck's summary → verdict (pure). A missing or unreadable answer PASSES with "unavailable": this
 * outside check only adds to the on-chain checks, it is never required.
 */
export function judgeRugCheck(summary) {
  if (!summary || typeof summary !== 'object' || !Array.isArray(summary.risks)) return { verdict: 'passed', checks: { rugcheck: 'unavailable' } };
  const danger = summary.risks.filter((r) => String(r?.level).toLowerCase() === 'danger' && RUGCHECK_BLOCKING.some((re) => re.test(String(r?.name ?? ''))));
  const score = Number.isFinite(summary.score_normalised) ? summary.score_normalised : null;
  const checks = { rugcheck: `${score != null ? `score ${score}` : 'no score'}${summary.risks.length ? `, ${summary.risks.map((r) => String(r?.name ?? '').slice(0, 40)).join('; ')}` : ''}` };
  if (danger.length) return { verdict: 'blocked', reason: `RugCheck: ${danger.map((r) => r.name).join('; ')}`, checks, kind: 'rugcheck' };
  return { verdict: 'passed', checks };
}
