// Small Solana JSON-RPC client (Helius or any other RPC provider).

import { netFetch } from './net.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class RpcError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export class Rpc {
  constructor(url, { log = console } = {}) {
    this.url = url;
    this.log = log;
    this.id = 0;
    // Solana "v1" transactions are live on mainnet since Sept 2026; reading them needs 1.
    this.maxTxVersion = 1;
  }

  async call(method, params = [], { timeoutMs = 10_000 } = {}) {
    const res = await netFetch('the Solana RPC (Helius)', this.url, {
      method: 'POST',
      readOnly: true, // v4.10.0: this client only reads, so it may use the connection that is kept open
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) throw new RpcError(`${method}: rate limited by RPC`, 429);
    if (res.status === 401 || res.status === 403) throw new RpcError(`${method}: RPC rejected the API key (HTTP ${res.status})`, res.status);
    const json = await res.json().catch(() => null);
    if (!json) throw new RpcError(`${method}: bad response from RPC (HTTP ${res.status})`, res.status);
    if (json.error) throw new RpcError(`${method}: ${json.error.message}`, json.error.code);
    return json.result;
  }

  /** `commitment`: 'confirmed' by default; R1.3's wallet check asks for 'finalized' (the fallback below keeps it). */
  async getTransaction(signature, { commitment = 'confirmed' } = {}) {
    try {
      return await this.call('getTransaction', [
        signature,
        { encoding: 'jsonParsed', commitment, maxSupportedTransactionVersion: this.maxTxVersion },
      ]);
    } catch (e) {
      // Very old RPCs don't accept version 1; fall back once (same commitment).
      if (e.code === -32602 && this.maxTxVersion === 1) {
        this.maxTxVersion = 0;
        return this.getTransaction(signature, { commitment });
      }
      throw e;
    }
  }

  /** Polls until the transaction is confirmed and readable, or gives up. */
  // The feed tells us about a trade as soon as it's "processed"; it becomes readable once
  // "confirmed" (usually under a second later), so we poll quickly until then.
  // v4.9.7: read at once (a trade usually shows up ~2 s after its block, often already readable), then every 100 ms.
  // v4.10.0: the next read starts 100 ms after the last one started, not 100 ms after its answer (an answer
  // takes ~100 ms, so the second try came ~100 ms later than needed). Only the first few overlap: a trade that
  // isn't readable by then is read one at a time, as before.
  async waitForTransaction(signature, { firstDelayMs = 0, intervalMs = 100, timeoutMs = 8000, overlapped = 5, maxRunning = 3 } = {}) {
    const started = Date.now();
    if (firstDelayMs > 0) await sleep(firstDelayMs);
    const running = new Set();
    let tx = null;
    let limited = false;
    let found;
    const first = new Promise((r) => (found = r));
    const read = async () => {
      try {
        const got = await this.getTransaction(signature);
        if (got && !tx) {
          tx = got;
          found();
        }
      } catch (e) {
        if (tx) return; // a slower read of a trade we already have
        if (e.code === 429) limited = true;
        else {
          this.lastReadError = e.message;
          this.lastReadErrorAt = Date.now();
          this.log.warn(`getTransaction ${signature.slice(0, 8)}…: ${e.message}`);
        }
      }
    };
    for (let n = 1; !tx && Date.now() - started < timeoutMs; n++) {
      const run = read().finally(() => running.delete(run));
      running.add(run);
      if (n > overlapped) await Promise.race([first, run]);
      if (!tx) await Promise.race([first, sleep(intervalMs)]);
      while (!tx && running.size >= maxRunning) await Promise.race([first, ...running]);
      if (!tx && limited) {
        limited = false;
        await Promise.race([first, sleep(600)]);
      }
    }
    if (!tx && running.size) await Promise.race([first, Promise.allSettled([...running])]);
    return tx;
  }

  async getBalanceLamports(address) {
    const r = await this.call('getBalance', [address, { commitment: 'confirmed' }]);
    return BigInt(r.value);
  }

  async getTokenAccounts(owner, mint) {
    const r = await this.call('getTokenAccountsByOwner', [
      owner,
      { mint },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]);
    return r.value ?? [];
  }

  /** Total balance of one token across all of the owner's token accounts (raw units). */
  async getTokenBalance(owner, mint) {
    const accounts = await this.getTokenAccounts(owner, mint);
    let amount = 0n;
    let decimals = null;
    for (const a of accounts) {
      const t = a.account?.data?.parsed?.info?.tokenAmount;
      if (!t) continue;
      amount += BigInt(t.amount);
      decimals = t.decimals;
    }
    return { amount, decimals };
  }

  async getTokenAccountAddresses(owner, mint) {
    return (await this.getTokenAccounts(owner, mint)).map((a) => a.pubkey);
  }

  /**
   * Token name/symbol via Helius DAS. Returns null if unavailable. Names don't change, so they're
   * remembered (misses are retried after 5 minutes), which saves Helius credits.
   */
  async getTokenInfo(mint, { again = false } = {}) {
    this.tokenInfoCache ??= new Map();
    const hit = this.tokenInfoCache.get(mint);
    if (hit && (hit.info || (!again && Date.now() - hit.at < 5 * 60_000))) return hit.info;
    let info = null;
    try {
      const r = await this.call('getAsset', { id: mint }, { timeoutMs: 4000 });
      const symbol = r?.token_info?.symbol || r?.content?.metadata?.symbol || null;
      const name = r?.content?.metadata?.name || null;
      info = symbol || name ? { symbol: String(symbol ?? '').trim().slice(0, 20) || null, name: String(name ?? '').trim().slice(0, 60) || null } : null;
    } catch {
      info = null;
    }
    this.tokenInfoCache.set(mint, { info, at: Date.now() });
    if (this.tokenInfoCache.size > 2000) this.tokenInfoCache.delete(this.tokenInfoCache.keys().next().value);
    return info;
  }

  /**
   * Who controls a token: can someone still print more of it (mint authority) or freeze
   * holders' tokens (freeze authority), and which Token-2022 extensions it uses.
   * Returns null if the token account doesn't exist.
   */
  async getMintInfo(mint) {
    const r = await this.call('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }], { timeoutMs: 4000 });
    const v = r?.value;
    if (!v) return null;
    const info = v.data?.parsed?.info ?? {};
    const exts = Array.isArray(info.extensions) ? info.extensions : [];
    const feeExt = exts.find((e) => e?.extension === 'transferFeeConfig');
    const fee = feeExt ? (feeExt.state ?? {}) : null; // present without a readable state: unreadable below (review)
    // Step 2: the higher of the current and the scheduled fee (the newer one takes over at an epoch).
    // Each fee must be a whole number; anything else (missing, null, text) makes the fee unreadable: NaN (needs review).
    const raw = fee ? [fee.newerTransferFee?.transferFeeBasisPoints, fee.olderTransferFee?.transferFeeBasisPoints] : [];
    const feeBps = !fee ? 0 : raw.every((x) => Number.isInteger(x)) ? Math.max(...raw) : NaN;
    return {
      isMint: v.data?.parsed?.type === 'mint', // Step 2: only a real token mint can pass the scam filter
      program: v.owner ?? null,
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      extensions: exts.map((e) => e?.extension).filter(Boolean),
      transferFeeBps: feeBps,
    };
  }

  /** v4.9.0: a coin's total supply in raw units (BigInt), or null. */
  async getTokenSupply(mint) {
    const r = await this.call('getTokenSupply', [mint, { commitment: 'confirmed' }], { timeoutMs: 4000 });
    const a = r?.value?.amount;
    return typeof a === 'string' && /^\d{1,40}$/.test(a) ? BigInt(a) : null;
  }

  /** v4.9.8: the newest few successful transactions of an address up to `blockTime` (seconds). Helius only. */
  async getTransactionsBefore(address, blockTime, { limit = 3, timeoutMs = 1000 } = {}) {
    return this.call('getTransactionsForAddress', [address, { transactionDetails: 'full', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, sortOrder: 'desc', limit, filters: { status: 'succeeded', blockTime: { lte: blockTime } } }], { timeoutMs });
  }

  async getSignaturesForAddress(address, limit = 20) {
    return (await this.call('getSignaturesForAddress', [address, { limit, commitment: 'confirmed' }])) ?? [];
  }

  async getHealth() {
    return this.call('getHealth', [], { timeoutMs: 5000 });
  }
}
