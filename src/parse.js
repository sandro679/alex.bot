// Works out what a wallet bought or sold in a transaction, from its balance changes.
// This doesn't care which app or DEX was used (Fomo, pump.fun, Raydium, Jupiter, Axiom…),
// and it also works when someone else signed and paid the fee (Fomo's relayer does this).

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const USD_MINTS = [USDC_MINT, USDT_MINT];
/** Fomo's relayer: it signs and pays for every Fomo trade (per Bitquery's Fomo docs). */
export const FOMO_RELAYER = 'AgmLJBMDCqWynYnQiPCuj9ewsNNsBJXyzoUhD9LJzN51';

// Changes smaller than this are fees / token-account rent, not a trade.
const SOL_DUST_LAMPORTS = 3_000_000n; // 0.003 SOL
const USD_DUST = 0.5;

// Data from the RPC is trusted to be well-formed, but a broken or hostile transaction must never
// crash the bot, so every number is read defensively.
const list = (x) => (Array.isArray(x) ? x : []);
/** A raw token amount: only a plain non-negative whole number counts; anything else is 0. */
function rawAmount(x) {
  if (typeof x === 'bigint') return x >= 0n ? x : 0n;
  if (typeof x === 'number') return Number.isSafeInteger(x) && x >= 0 ? BigInt(x) : 0n;
  if (typeof x === 'string' && /^\d{1,40}$/.test(x)) return BigInt(x);
  return 0n;
}
const decimalsOf = (b) => {
  const d = b?.uiTokenAmount?.decimals;
  return Number.isInteger(d) && d >= 0 && d <= 30 ? d : 0;
};
/** Lamports at position i of a balances list (0 if missing or broken). */
const lamportsAt = (arr, i) => rawAmount(list(arr)[i]);

export function accountKeys(tx) {
  const msgKeys = list(tx?.transaction?.message?.accountKeys);
  const keys = msgKeys.map((k) => (typeof k === 'string' ? k : typeof k?.pubkey === 'string' ? k.pubkey : null));
  const loaded = tx?.meta?.loadedAddresses;
  const total = list(tx?.meta?.preBalances).length;
  if (loaded && typeof loaded === 'object' && keys.length < total) keys.push(...list(loaded.writable), ...list(loaded.readonly));
  return keys.map((k) => (typeof k === 'string' ? k : null));
}

/** Sums token balances per mint for one owner. */
function ownerTokens(meta, owner) {
  const tokens = new Map();
  for (const [arr, field] of [[meta.preTokenBalances, 'pre'], [meta.postTokenBalances, 'post']]) {
    for (const b of list(arr)) {
      if (!b || b.owner !== owner || typeof b.mint !== 'string' || !b.mint) continue;
      const t = tokens.get(b.mint) ?? { pre: 0n, post: 0n, decimals: decimalsOf(b) };
      t[field] += rawAmount(b.uiTokenAmount?.amount);
      tokens.set(b.mint, t);
    }
  }
  return tokens;
}

/**
 * @returns {Array<{side:'buy'|'sell', mint:string, decimals:number, amount:bigint,
 *   sizeSol?:number|null, fraction?:number, solChange:number, usdChange:number}>}
 * `sizeSol`: SOL paid (buy) or received (sell), USD counted at the SOL price; null when unknown.
 */
export function detectSwaps(tx, owner, { solPriceUsd = null } = {}) {
  const meta = tx?.meta;
  if (!meta || typeof meta !== 'object' || meta.err) return [];

  // Native SOL change of the owner (the network fee is added back if they paid it).
  let lamports = 0n;
  const keys = accountKeys(tx);
  const idx = keys.indexOf(owner);
  if (idx >= 0 && Array.isArray(meta.preBalances) && Array.isArray(meta.postBalances)) {
    lamports = lamportsAt(meta.postBalances, idx) - lamportsAt(meta.preBalances, idx);
    if (idx === 0) lamports += rawAmount(meta.fee);
  }

  // Token balance changes, summed per mint over every token account the owner has.
  const tokens = ownerTokens(meta, owner);

  // Wrapped SOL counts as SOL; USDC/USDT count as dollars.
  const wsol = tokens.get(SOL_MINT);
  if (wsol) {
    lamports += wsol.post - wsol.pre;
    tokens.delete(SOL_MINT);
  }
  let usd = 0;
  for (const m of USD_MINTS) {
    const t = tokens.get(m);
    if (!t) continue;
    usd += Number(t.post - t.pre) / 10 ** t.decimals;
    tokens.delete(m);
  }

  const solChange = Number(lamports) / 1e9;
  const paidQuote = lamports < -SOL_DUST_LAMPORTS || usd < -USD_DUST;
  const gotQuote = lamports > SOL_DUST_LAMPORTS || usd > USD_DUST;

  const ups = [];
  const downs = [];
  for (const [mint, t] of tokens) {
    const d = t.post - t.pre;
    if (d > 0n) ups.push({ mint, ...t, delta: d });
    else if (d < 0n) downs.push({ mint, ...t, delta: -d });
  }

  const events = [];
  // Something went up while they paid SOL/USD (or another token) → a buy.
  for (const u of ups) {
    if (!paidQuote && downs.length === 0) continue; // received for free = transfer/airdrop, not a buy
    let sizeSol = null;
    if (paidQuote && downs.length === 0) {
      const solPart = Math.max(0, -solChange);
      const usdPart = usd < 0 ? -usd : 0;
      if (usdPart === 0) sizeSol = solPart;
      else if (solPriceUsd) sizeSol = solPart + usdPart / solPriceUsd;
    }
    events.push({ side: 'buy', mint: u.mint, decimals: u.decimals, amount: u.delta, sizeSol, solChange, usdChange: usd });
  }
  // Something went down while they received SOL/USD (or another token) → a sell.
  for (const d of downs) {
    if (!gotQuote && ups.length === 0) continue; // sent away for nothing = transfer, not a sell
    const fraction = d.pre > 0n ? Number((d.delta * 1_000_000n) / d.pre) / 1_000_000 : 1;
    // What they got for it, in SOL (USD converted with the SOL price), when it was one coin for SOL/USD.
    let sizeSol = null;
    if (gotQuote && ups.length === 0 && downs.length === 1) {
      const solPart = Math.max(0, solChange);
      const usdPart = usd > 0 ? usd : 0;
      if (usdPart === 0) sizeSol = solPart;
      else if (solPriceUsd) sizeSol = solPart + usdPart / solPriceUsd;
    }
    events.push({ side: 'sell', mint: d.mint, decimals: d.decimals, amount: d.delta, fraction: Math.min(1, fraction), sizeSol, solChange, usdChange: usd });
  }
  return events;
}

/**
 * A plain summary of a transaction from one wallet's point of view, for troubleshooting:
 * who paid, which programs ran, and every balance that changed (the wallet's own and others').
 */
export function describeTx(tx, owner) {
  const meta = tx?.meta && typeof tx.meta === 'object' ? tx.meta : {};
  const keys = accountKeys(tx);
  const idx = keys.indexOf(owner);
  const sol = idx >= 0 ? Number(lamportsAt(meta.postBalances, idx) - lamportsAt(meta.preBalances, idx)) / 1e9 : 0;
  const byKey = new Map();
  for (const [arr, field] of [[meta.preTokenBalances, 'pre'], [meta.postTokenBalances, 'post']]) {
    for (const b of list(arr)) {
      if (!b || typeof b.mint !== 'string') continue;
      const ownerKey = typeof b.owner === 'string' ? b.owner : '?';
      const k = `${ownerKey}|${b.mint}`;
      const d = byKey.get(k) ?? { owner: ownerKey, mint: b.mint, pre: 0n, post: 0n, decimals: decimalsOf(b) };
      d[field] += rawAmount(b.uiTokenAmount?.amount);
      byKey.set(k, d);
    }
  }
  const name = (m) => (m === USDC_MINT ? 'USDC' : m === USDT_MINT ? 'USDT' : m === SOL_MINT ? 'WSOL' : m);
  const tokenChanges = [...byKey.values()]
    .filter((d) => d.post !== d.pre)
    .map((d) => ({ owner: d.owner === owner ? 'THIS WALLET' : d.owner ?? '?', token: name(d.mint), change: Number(d.post - d.pre) / 10 ** d.decimals }))
    .sort((x, y) => (x.owner === 'THIS WALLET' ? -1 : 0) - (y.owner === 'THIS WALLET' ? -1 : 0))
    .slice(0, 14);
  const programs = [...new Set(list(meta.logMessages).map((l) => (typeof l === 'string' ? /^Program (\w+) invoke \[1\]/.exec(l)?.[1] : null)).filter(Boolean))].slice(0, 8);
  return { failed: !!meta.err, paidBy: keys[0] === FOMO_RELAYER ? 'FOMO' : keys[0] ?? '?', walletInAccountList: idx >= 0, walletSolChange: sol, tokenChanges, programs };
}

export const FEE_KIND = "fee from someone else's Fomo trade";

/** Why a transaction that isn't a trade isn't one, in a few words. */
export function notTradeKind(d) {
  const mine = d.tokenChanges.filter((c) => c.owner === 'THIS WALLET');
  const stable = (c) => c.token === 'USDC' || c.token === 'USDT' || c.token === 'WSOL';
  // Fomo pays popular traders a cut when others trade: the wallet itself isn't in the
  // transaction, only its USDC account gets a little, while someone else swaps a token.
  const othersSwapped = d.tokenChanges.some((c) => c.owner !== 'THIS WALLET' && !stable(c));
  if (d.paidBy === 'FOMO' && !d.walletInAccountList && mine.length && mine.every((c) => c.token === 'USDC' && c.change > 0) && othersSwapped) return FEE_KIND;
  if (!mine.length && Math.abs(d.walletSolChange) < 0.003) return 'nothing changed for this wallet';
  if (mine.length && mine.every((c) => !stable(c) && c.change > 0)) return 'got tokens for free (airdrop or spam)';
  if (mine.length && mine.every((c) => !stable(c) && c.change < 0)) return 'sent tokens away';
  if (mine.length && mine.every(stable)) return mine.some((c) => c.change > 0) ? 'money in (USDC/SOL)' : 'money out (USDC/SOL)';
  if (!mine.length) return d.walletSolChange > 0 ? 'money in (USDC/SOL)' : 'money out (USDC/SOL)';
  return 'other';
}
