// v4.10.0 copy speed: what the live feed already says about a trade. The feed's message carries the
// transaction's log lines, and pump.fun writes each trade into them (its "TradeEvent"): the coin, the SOL
// and the tokens. Reading it takes no request, so the price and the safety questions can be asked while the
// transaction itself is still being read.
//
// It is only a hint: nothing is bought because of it. The copy is decided on the confirmed transaction, as
// before, and answers fetched for another coin are thrown away.

import { encode } from './base58.js';

const TRADE_EVENT = Buffer.from([189, 219, 127, 211, 78, 230, 97, 238]);
const PREFIX = 'Program data: ';
const MIN_BYTES = 57; // discriminator 8, mint 32, SOL u64, tokens u64, is-buy 1

/** { side, mint, sol (lamports), tokens (raw) } when the logs show trades of exactly one coin, all one way; else null. */
export function tradeHint(logs) {
  if (!Array.isArray(logs)) return null;
  let hint = null;
  for (const line of logs) {
    if (typeof line !== 'string' || !line.startsWith(PREFIX)) continue;
    const b = Buffer.from(line.slice(PREFIX.length), 'base64');
    if (b.length < MIN_BYTES || !b.subarray(0, 8).equals(TRADE_EVENT)) continue;
    const mint = encode(b.subarray(8, 40));
    const side = b[56] === 1 ? 'buy' : 'sell';
    const sol = b.readBigUInt64LE(40);
    const tokens = b.readBigUInt64LE(48);
    if (!hint) hint = { side, mint, sol, tokens };
    else if (hint.mint !== mint || hint.side !== side) return null;
    else {
      hint.sol += sol;
      hint.tokens += tokens;
    }
  }
  return hint && hint.sol > 0n && hint.tokens > 0n ? hint : null;
}
