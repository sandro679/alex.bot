// Throws thousands of random, broken and hostile "transactions" at the parser. It must never
// crash, and anything it reports as a trade must be well-formed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSwaps, describeTx, notTradeKind, accountKeys, SOL_MINT, USDC_MINT } from '../src/parse.js';
import './helpers.js'; // R1: stops here if the no-live tripwire is missing

// Small seeded random generator, so a failure can be reproduced.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

test('fuzz: 5,000 random broken transactions never crash the parser', () => {
  const r = rng(20261122);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const OWNER = 'Owner1111111111111111111111111111111111111';
  const mints = [SOL_MINT, USDC_MINT, 'MintA111111111111111111111111111111111111111', 'MintB111111111111111111111111111111111111111'];
  const weird = () => pick([undefined, null, '', 'abc', '-5', '1.5', '1e30', '99999999999999999999999999', 0, -1, NaN, Infinity, {}, [], true, '0x10', ' 7 ', 12345, '12345']);
  const amount = () => (r() < 0.7 ? String(Math.floor(r() * 1e12)) : weird());
  const balance = () => ({
    accountIndex: r() < 0.9 ? Math.floor(r() * 6) : weird(),
    mint: r() < 0.9 ? pick(mints) : weird(),
    owner: r() < 0.6 ? OWNER : r() < 0.9 ? 'Other11111111111111111111111111111111111111' : weird(),
    uiTokenAmount: r() < 0.9 ? { amount: amount(), decimals: r() < 0.9 ? pick([0, 6, 9]) : weird() } : weird(),
  });
  const list = () => (r() < 0.85 ? Array.from({ length: Math.floor(r() * 5) }, balance) : weird());
  const nums = () => (r() < 0.85 ? Array.from({ length: Math.floor(r() * 6) }, () => (r() < 0.9 ? Math.floor(r() * 1e10) : weird())) : weird());
  const keys = () => (r() < 0.85 ? Array.from({ length: Math.floor(r() * 6) }, () => (r() < 0.5 ? { pubkey: r() < 0.5 ? OWNER : 'K' + Math.floor(r() * 1e6) } : r() < 0.8 ? OWNER : weird())) : weird());

  let events = 0;
  for (let i = 0; i < 5000; i++) {
    const tx =
      r() < 0.05
        ? weird()
        : {
            meta: r() < 0.95 ? { err: r() < 0.1 ? { x: 1 } : null, fee: r() < 0.9 ? 5000 : weird(), preBalances: nums(), postBalances: nums(), preTokenBalances: list(), postTokenBalances: list(), loadedAddresses: r() < 0.2 ? { writable: keys(), readonly: weird() } : undefined } : weird(),
            transaction: r() < 0.95 ? { message: r() < 0.95 ? { accountKeys: keys() } : weird() } : weird(),
          };
    let out;
    assert.doesNotThrow(() => (out = detectSwaps(tx, OWNER, { solPriceUsd: r() < 0.5 ? 140 : null })), `detectSwaps crashed on case ${i}`);
    assert.ok(Array.isArray(out));
    for (const ev of out) {
      events++;
      assert.ok(ev.side === 'buy' || ev.side === 'sell');
      assert.equal(typeof ev.mint, 'string');
      assert.ok(ev.mint.length > 0);
      assert.equal(typeof ev.amount, 'bigint');
      assert.ok(ev.amount > 0n);
      if (ev.side === 'sell') assert.ok(ev.fraction > 0 && ev.fraction <= 1, `fraction ${ev.fraction}`);
      if (ev.sizeSol != null) assert.ok(Number.isFinite(ev.sizeSol) && ev.sizeSol >= 0, `sizeSol ${ev.sizeSol}`);
    }
    assert.doesNotThrow(() => accountKeys(tx), `accountKeys crashed on case ${i}`);
    let d;
    assert.doesNotThrow(() => (d = describeTx(tx, OWNER)), `describeTx crashed on case ${i}`);
    assert.doesNotThrow(() => notTradeKind(d), `notTradeKind crashed on case ${i}`);
  }
  assert.ok(events > 100, `the fuzzer also produced real-looking trades (${events})`);
});
