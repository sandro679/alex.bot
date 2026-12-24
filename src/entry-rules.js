// v4.9.8 entry rules (all off by default): which trader buys are worth copying. Pure rules, no network and
// no state; trader.js runs them and records the skips. Chosen on the replay of 17-21 Dec 2026.
//
//   onlypump  copy only coins launched on pump.fun or letsbonk (their address ends in "pump" or "bonk")
//   maxmcap   skip a coin whose market cap, at the price the trader paid, is this many SOL or more
//   nopool    skip a coin that already left its launch curve and trades in a pool (v4.14.0, on by default)
//   maxrise5  skip a coin whose price rose this % or more in the 5 minutes before the trader's buy

import { accountKeys } from './parse.js';

/** A pump.fun or letsbonk coin has 1,000,000,000 tokens with 6 decimals: 1e15 raw units. */
export const LAUNCHPAD_SUPPLY_RAW = 1e15;

/** 'pump' or 'bonk' when the coin's address ends in it (capitals count, as in every Solana address), or null. */
export function launchpadOf(mint) {
  return /(pump|bonk)$/.exec(String(mint ?? ''))?.[1] ?? null;
}

/** onlypump: why this coin isn't copied, or null. */
export function coinTypeBlock(mint, s) {
  if (!(Number(s?.onlyPump ?? 0) > 0) || launchpadOf(mint)) return null;
  return `coin type: not a pump.fun or letsbonk coin (its address ends in "${String(mint ?? '').slice(-4)}"), and you copy only those (onlypump 1)`;
}

/** Market cap in SOL: price (SOL per raw unit) x supply (raw units), or null when either is unknown. */
export function marketCapSol(price, supplyRaw) {
  const cap = Number(price) * Number(supplyRaw);
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

const sol = (n) => (n >= 100 ? String(Math.round(n)) : n.toFixed(1));

/**
 * maxmcap: why this coin isn't copied at market cap `cap` (SOL), or null (off, unknown, or below the limit).
 * v4.15.0: minMcapSol is one wallet's own lowest market cap (/mcap NAME 400-1000); there an unknown cap blocks.
 */
export function marketCapBlock(cap, s) {
  const min = Number(s?.minMcapSol ?? 0);
  if (min > 0 && !(cap >= min)) return `market cap: ${cap == null ? 'unknown' : `${sol(cap)} SOL at the price they paid`} (you copy this trader only from ${min} SOL up)`;
  const max = Number(s?.maxMcapSol ?? 0);
  if (!(max > 0) || cap == null || !(cap >= max)) return null;
  return `market cap: ${sol(cap)} SOL at the price they paid (your limit is ${max} SOL)`;
}

// ---------------------------------------------------------------- nopool (v4.14.0)

/**
 * nopool: why this coin isn't copied, or null. `read` is readTraderBuy's result plus pool.curve (usesCurve).
 * The live stop-loss can't watch a coin in a pool. Asked for by the owner; in the replay of 17-23 Dec 2026
 * it changed the result very little. When the trade doesn't show where it happened, the coin isn't copied
 * either. undefined = no transaction at hand (null, an unreadable one, is refused by the rug shield).
 */
export function poolBlock(read, s) {
  if (!(Number(s?.noPool ?? 0) > 0) || read == null) return null;
  if (!read.pool) return "pool coin: their trade doesn't show whether it is still on its launch curve, and you copy only those (nopool 1)";
  if (read.pool.curve) return null;
  return 'pool coin: it already left its launch curve and trades in a pool, and you skip those (nopool 1)';
}

// ---------------------------------------------------------------- maxrise5

// The bonding curves (pump.fun, LaunchLab/letsbonk) price a coin as if they held 73M more tokens than they do.
const CURVE_PROGRAMS = new Set(['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj']);
const CURVE_VIRTUAL_RAW = 73e12;
const list = (x) => (Array.isArray(x) ? x : []);

/** True when the transaction trades on a bonding curve that uses the account `pool`. */
export function usesCurve(tx, pool) {
  const keys = accountKeys(tx);
  const key = (k) => (typeof k === 'number' ? keys[k] : k);
  const all = [...list(tx?.transaction?.message?.instructions), ...list(tx?.meta?.innerInstructions).flatMap((i) => list(i?.instructions))];
  return all.some((i) => CURVE_PROGRAMS.has(i?.programId ?? keys[i?.programIdIndex]) && list(i.accounts).some((a) => key(a) === pool));
}

/** The raw tokens of `mint` the pool holds after the newest of `txs` that shows it, or null. */
export function poolTokensIn(txs, pool, mint) {
  for (const tx of list(txs)) {
    const mine = list(tx?.meta?.postTokenBalances).filter((b) => b?.owner === pool && b?.mint === mint);
    if (mine.length) return mine.reduce((sum, b) => sum + Number(b.uiTokenAmount?.amount), 0);
  }
  return null;
}

/**
 * How much the price rose between `before` (the pool's raw tokens 5 minutes earlier) and the moment just
 * before the trader's buy (0.44 = +44%), or null when it can't be worked out. A pool's price depends only on
 * the tokens it holds: price ~ 1 / tokens². `pool` = readTraderBuy's pool (gave, tokensAfter) plus `curve`.
 */
export function rise5(pool, before) {
  if (!pool || pool.tokensAfter == null || before == null) return null;
  const off = pool.curve ? CURVE_VIRTUAL_RAW : 0;
  const t0 = Number(pool.tokensAfter) + Number(pool.gave);
  const t5 = Number(before);
  if (!(t0 > 0) || !(t5 > 0)) return null;
  const rise = ((t5 + off) / (t0 + off)) ** 2 - 1;
  return Number.isFinite(rise) ? rise : null;
}

/** maxrise5: why this coin isn't copied at a 5-minute rise of `rise`, or null (off, unknown, or below the limit). */
export function riseBlock(rise, s) {
  const max = Number(s?.maxRise5Pct ?? 0);
  if (!(max > 0) || rise == null || !(rise * 100 >= max - 1e-9)) return null;
  return `price spike: up ${Math.round(rise * 100)}% in the 5 minutes before they bought (your limit is ${max}%)`;
}
