// v4.12.0 live stop-loss: the price of a pump.fun coin that is still on its launch curve, read from the
// curve's own account. The live feed sends that account after every trade, so a fall is seen at once,
// without a request. The number is only the alarm: a coin is sold on Jupiter's price, as before.

import crypto from 'node:crypto';
import { decode, encode } from './base58.js';
import { isWallet } from './rug-guard.js';

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const FEE = 0.0125; // pump.fun's fee on a sale
const cache = new Map();

/** The address of a coin's launch curve (a program address: the first one that no wallet can own), or null. */
export function curveAddress(mint) {
  if (cache.has(mint)) return cache.get(mint);
  let found = null;
  try {
    const key = Buffer.from(decode(mint));
    if (key.length === 32) {
      const program = Buffer.from(decode(PUMP_PROGRAM));
      for (let bump = 255; bump >= 0 && !found; bump--) {
        const a = encode(crypto.createHash('sha256').update(Buffer.concat([Buffer.from('bonding-curve'), key, Buffer.from([bump]), program, Buffer.from('ProgramDerivedAddress')])).digest());
        if (!isWallet(a)) found = a;
      }
    }
  } catch {}
  cache.set(mint, found);
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return found;
}

/** { sol (lamports), tokens (raw) } of the curve (base64 account data); null when unreadable, empty or finished. */
export function readCurve(base64) {
  const b = Buffer.from(String(base64 ?? ''), 'base64');
  if (b.length < 49 || b[48] !== 0) return null; // b[48]: the coin moved to a pool
  const tokens = Number(b.readBigUInt64LE(8));
  const sol = Number(b.readBigUInt64LE(16));
  return tokens > 0 && sol > 0 ? { sol, tokens } : null;
}

/** What `amount` raw tokens would sell for on the curve now, in SOL (price impact and fee included). */
export function curveValueSol(curve, amount) {
  const n = Number(amount);
  return ((curve.sol * n) / (curve.tokens + n) / 1e9) * (1 - FEE);
}
