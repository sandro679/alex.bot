// Jupiter Swap API v2 (https://developers.jup.ag/docs/swap/order-and-execute).
// /order gives a quote (and an unsigned transaction when `taker` is set);
// /execute sends our signed transaction and waits for it to land.
// Jupiter picks priority fees and slippage automatically unless SLIPPAGE_BPS is set.

import { netFetch } from './net.js';

export class Jupiter {
  constructor({ apiKey = '', baseUrl = 'https://api.jup.ag/swap/v2' } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  headers(extra = {}) {
    return this.apiKey ? { 'x-api-key': this.apiKey, ...extra } : extra;
  }

  async order({ inputMint, outputMint, amount, taker, slippageBps }) {
    const q = new URLSearchParams({ inputMint, outputMint, amount: String(amount) });
    if (taker) q.set('taker', taker);
    if (slippageBps) q.set('slippageBps', String(slippageBps));
    const res = await netFetch('Jupiter', `${this.baseUrl}/order?${q}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const why = body.error || body.message || body.errorMessage || `HTTP ${res.status}`;
      const err = new Error(`Jupiter: ${why}`);
      err.status = res.status;
      err.retryable = res.status >= 500 || res.status === 429;
      throw err;
    }
    return body;
  }

  async execute({ signedTransaction, requestId }) {
    let res;
    try {
      res = await netFetch('Jupiter', `${this.baseUrl}/execute`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ signedTransaction, requestId }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (e) {
      // The signed trade may already be on its way, so never blindly retry (no double buys).
      e.message += '. The trade may or may not have gone through; check the bot wallet in Phantom or on Solscan';
      e.retryable = false;
      e.unknownOutcome = true;
      throw e;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok && !body.status) {
      const err = new Error(`Jupiter execute: ${body.error || body.message || `HTTP ${res.status}`}`);
      err.retryable = res.status >= 500 || res.status === 429;
      throw err;
    }
    return body;
  }

  /** Quote only: how much `outputMint` you'd get for `amount` of `inputMint` (raw units). */
  async quoteOut(inputMint, outputMint, amount) {
    const o = await this.order({ inputMint, outputMint, amount });
    if (o.outAmount == null) throw new Error(`Jupiter: no price for this token${o.errorMessage ? ` (${o.errorMessage})` : ''}`);
    return BigInt(o.outAmount);
  }
}

/** Turns an /order response without a transaction into a readable error. */
export function orderError(order) {
  const code = Number(order?.errorCode);
  let msg;
  if (code === 1) msg = 'not enough balance for this trade';
  else if (code === 2) msg = 'not enough SOL left to pay network fees';
  else msg = order?.errorMessage || 'Jupiter could not build this swap (no route?)';
  const err = new Error(msg);
  err.retryable = !(code === 1 || code === 2);
  return err;
}
