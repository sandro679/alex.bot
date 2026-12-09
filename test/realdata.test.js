// Replays REAL Fomo transactions (from two wallet checks on 22 Nov 2026) through the parser and
// the copy engine, so real-world shapes stay covered: Fomo's relayer paying, USDC-paid buys and
// sells, fee income from other people's trades, withdrawals, spam.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { detectSwaps, describeTx, notTradeKind, FEE_KIND, FOMO_RELAYER, SOL_MINT, USDC_MINT } from '../src/parse.js';
import { CopyTrader } from '../src/trader.js';
import { tb, tmpStore, FakeJupiter, FakeRpc, quietLog, randomAddress } from './helpers.js';

const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const MINTS = { USDC: USDC_MINT, USDT: USDT_MINT, WSOL: SOL_MINT };
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/fomo-real.json', import.meta.url), 'utf8'));
const STABLE = new Set([USDC_MINT, USDT_MINT, SOL_MINT]);

/** Turns a saved summary back into a transaction with the same balance changes. */
function rebuild(t, wallet) {
  const payer = t.paidBy === 'FOMO' ? FOMO_RELAYER : t.paidBy;
  const keys = [payer];
  if (t.walletInAccountList && payer !== wallet) keys.push(wallet);
  const preTok = [];
  const postTok = [];
  for (const c of t.tokenChanges) {
    const owner = c.owner === 'THIS WALLET' ? wallet : c.owner;
    const mint = MINTS[c.token] ?? c.token;
    const dec = mint === SOL_MINT ? 9 : 6;
    const raw = BigInt(Math.round(c.change * 10 ** dec));
    // The trader's own memecoin: a buy starts from 0, a sell sells everything they had.
    // Everything else sits on a big balance.
    let pre = 10n ** 15n;
    if (owner === wallet && !STABLE.has(mint)) pre = raw < 0n ? -raw : 0n;
    const idx = keys.length;
    keys.push(randomAddress());
    preTok.push(tb(idx, mint, owner, pre.toString(), dec));
    postTok.push(tb(idx, mint, owner, (pre + raw).toString(), dec));
  }
  const pre = keys.map(() => 5_000_000_000);
  const post = [...pre];
  const wi = keys.indexOf(wallet);
  if (wi >= 0) post[wi] += Math.round(t.walletSolChange * 1e9);
  return {
    slot: 1,
    meta: { err: null, fee: 5000, preBalances: pre, postBalances: post, preTokenBalances: preTok, postTokenBalances: postTok },
    transaction: { message: { accountKeys: keys.map((k, i) => ({ pubkey: k, signer: i === 0, writable: true })) }, signatures: [t.signature] },
  };
}

test('real Fomo transactions: every buy and sell is found, and nothing else is mistaken for a trade', () => {
  for (const w of fixture.wallets) {
    let checked = 0;
    for (const t of w.transactions) {
      const tx = rebuild(t, w.wallet);
      const events = detectSwaps(tx, w.wallet, { solPriceUsd: 140 });
      if (t.kind === 'buy' || t.kind === 'sell') {
        assert.equal(events.length, 1, `${w.trader} ${t.signature.slice(0, 8)}: one ${t.kind}`);
        assert.equal(events[0].side, t.kind);
        assert.ok(!STABLE.has(events[0].mint), 'the traded coin is not a stablecoin');
        if (t.kind === 'buy') assert.ok(events[0].sizeSol > 5, 'USDC buys are sized in SOL (about $1,000–2,000)');
        if (t.kind === 'sell') assert.equal(events[0].fraction, 1);
      } else {
        assert.deepEqual(events, [], `${w.trader} ${t.signature.slice(0, 8)} (${t.kind}) is not a trade`);
      }
      checked++;
    }
    assert.equal(checked, 50);
  }
});

test('real Fomo transactions: fee income, money moves and spam get the right labels', () => {
  const count = (w) => {
    const c = {};
    for (const t of w.transactions) {
      const tx = rebuild(t, w.wallet);
      const k = detectSwaps(tx, w.wallet).length ? t.kind : notTradeKind(describeTx(tx, w.wallet));
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  };
  const [niyedie, niuniu] = fixture.wallets;
  assert.deepEqual(count(niyedie), { [FEE_KIND]: 40, 'money in (USDC/SOL)': 3, 'money out (USDC/SOL)': 3, sell: 2, buy: 1, 'got tokens for free (airdrop or spam)': 1 });
  assert.deepEqual(count(niuniu), { [FEE_KIND]: 38, 'money in (USDC/SOL)': 4, buy: 2, 'money out (USDC/SOL)': 3, sell: 3 });
});

test("real Fomo transactions: niuniu's day replayed through the copy engine (practice, all protections on)", async () => {
  const w = fixture.wallets[1];
  const store = tmpStore();
  const rpc = new FakeRpc();
  rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, safetyChecks: 1 };
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults });
  trader.solPriceUsd = 140;
  trader.solPriceAt = Date.now(); // a current price (step 4b refuses dollar-paid buys without one)
  await trader.addWallet(w.wallet, 'niuniu');

  const coin = '2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM';
  // niuniu paid $1,000 (7.14 SOL at $140) for 97,575.39 tokens = 97,575,389,970 raw units (6 decimals):
  // about 0.0732 lamports per raw unit. The fake Jupiter price is in lamports per raw unit.
  jupiter.prices[coin] = 0.0736; // +0.5% vs the trader: close enough to copy
  const ordered = [...w.transactions].reverse(); // oldest first
  const own = ordered.filter((t) => t.kind === 'buy' || t.kind === 'sell');
  const buys = own.filter((t) => t.kind === 'buy');
  const sells = own.filter((t) => t.kind === 'sell');
  // Their two buys today, then (as a test) their sells: the bot buys once, then sells everything.
  for (const t of [...buys, ...sells]) await trader.processTx(rebuild(t, w.wallet), t.signature, [w.wallet], Date.now());
  assert.equal(trader.state.stats.practice.buys, 1, 'second buy of the same coin is not doubled');
  assert.equal(trader.book()[coin], undefined, 'their sell closed our position');
  assert.equal(trader.state.stats.practice.sells, 1);
  assert.ok(alerts.some((a) => /Copied BUY/.test(a) && /niuniu/.test(a)));
  assert.ok(alerts.some((a) => /Copied SELL/.test(a)));
  // The same real buy, but the price already doubled: skipped by the no-chasing rule.
  jupiter.prices[coin] = 0.15;
  await trader.processTx(rebuild(buys[0], w.wallet), 'again', [w.wallet], Date.now());
  assert.equal(trader.book()[coin], undefined);
  assert.match(trader.state.skips.at(-1).reason, /already \+10[0-9]\.\d% higher/);
  // The 88 fee/money transactions never trigger anything.
  const before = jupiter.orders.length;
  for (const t of ordered.filter((x) => x.kind !== 'buy' && x.kind !== 'sell')) await trader.processTx(rebuild(t, w.wallet), t.signature, [w.wallet], Date.now());
  assert.equal(jupiter.orders.length, before, 'no Jupiter calls for non-trades');
});

test("real Fomo transactions: the wallet check's round-trip maths finds niyedie's real -84% trade", async () => {
  const { roundTrips } = await import('../src/assistant-tools.js');
  const w = fixture.wallets[0];
  const events = [];
  w.transactions.forEach((t, i) => {
    const tx = rebuild(t, w.wallet);
    for (const ev of detectSwaps(tx, w.wallet, { solPriceUsd: 140 })) events.push({ t: 10_000 - i, ev }); // the report is newest first
  });
  const r = roundTrips(events, 140);
  assert.equal(r.list.length, 1);
  assert.equal(r.list[0].mint, '7DQQejSWt4bgNmGFFD6QPPUA1YLoMxWhz4roN5CQjE9k');
  assert.equal(r.list[0].result_pct, -83.6, 'bought $2,000, sold for $327.60');
  assert.equal(r.list[0].fully_sold, true);
  assert.equal(r.won, 0);
  assert.equal(r.lost, 1);
  assert.equal(r.unmatchedSells, 1, 'the other sell was of a coin bought before the window');
});

test('round trips: partial sells add up, unknown prices and sells without a buy are left out', async () => {
  const { roundTrips } = await import('../src/assistant-tools.js');
  const ev = (side, mint, extra) => ({ side, mint, amount: 1n, ...extra });
  const r = roundTrips(
    [
      { t: 1, ev: ev('buy', 'WIN', { sizeSol: 1 }) },
      { t: 2, ev: ev('sell', 'WIN', { solChange: 0.9, usdChange: 0, fraction: 0.5 }) },
      { t: 3, ev: ev('sell', 'WIN', { solChange: 0, usdChange: 140, fraction: 1 }) }, // $140 = 1 SOL
      { t: 4, ev: ev('sell', 'OLD', { solChange: 5, fraction: 1 }) }, // never saw the buy
      { t: 5, ev: ev('buy', 'NOPRICE', { sizeSol: null }) },
      { t: 6, ev: ev('sell', 'NOPRICE', { solChange: 1, fraction: 1 }) },
      { t: 7, ev: ev('buy', 'HOLD', { sizeSol: 2 }) },
      { t: 8, ev: ev('sell', 'HOLD', { solChange: 0.5, fraction: 0.25 }) },
    ],
    140,
  );
  // WIN: sold half for 0.9 and the rest for $140 (1 SOL): 1.9 back on 1 spent = +90%.
  // HOLD: sold a quarter (cost 0.5) for 0.5: break-even so far, still holding the rest.
  assert.deepEqual(r.list.map((x) => [x.mint, x.result_pct, x.sold_pct, x.fully_sold]), [['WIN', 90, 100, true], ['HOLD', 0, 25, false]]);
  assert.equal(r.unmatchedSells, 1);
  assert.equal(r.won, 1);
  assert.equal(r.lost, 0, 'break-even is not a loss');
  assert.equal(r.totalSol, 0.9);
});
