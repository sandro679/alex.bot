import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader, buildPosition, liveSaleAmount } from '../src/trader.js';
import { detectSwaps } from '../src/parse.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog, addressOnlyWallet, liveStandIn } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, safetyChecks: 0 };

function setup({ prices = {}, keypair = null, defaults = {} } = {}) {
  const store = tmpStore();
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter(prices);
  const alerts = [];
  const trader = new CopyTrader({ store, rpc, jupiter, keypair, notify: async (t) => alerts.push(t), log: quietLog, defaults: { ...DEFAULTS, ...defaults } });
  return { store, rpc, jupiter, alerts, trader };
}

const buyTx = (trader, mint, { sol = 1, amount = 1_000_000 } = {}) =>
  makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - sol * SOL - 5000 - RENT, 50 * SOL + sol * SOL, RENT], postTok: [tb(2, mint, trader, amount)] });

const sellTx = (trader, mint, pre, post) =>
  makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, pre)], postTok: post ? [tb(2, mint, trader, post)] : [] });

/**
 * R1: live-path tests never switch the bot to live. The bot stays in practice; the live buy decision
 * is called directly for 'live', and the trader's liveSwap is a recording stand-in (nothing signed or sent).
 */
async function liveBuy(trader, owner, tx, signature) {
  for (const ev of detectSwaps(tx, owner)) if (ev.side === 'buy') await trader.copyBuyAs('live', owner, ev, signature, Date.now());
}
const SOL_MINT = 'So11111111111111111111111111111111111111112';
/** Stand-in answers priced like the fake Jupiter: tokens for SOL in, lamports for tokens in. */
const quoteFrom = (jupiter) => (inputMint, outputMint, amount) =>
  inputMint === SOL_MINT ? BigInt(Math.floor(Number(amount) / jupiter.rate(outputMint))) : BigInt(Math.floor(Number(amount) * jupiter.rate(inputMint)));

test('practice mode: copies a buy, a partial sell and the final sell with correct profit', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, alerts, store } = setup({ prices: { [MINT]: 100 } }); // 100 lamports per raw unit
  await trader.addWallet(A, 'alex');

  await trader.processTx(buyTx(A, MINT), 's1', [A], Date.now());
  const pos = trader.book('practice')[MINT];
  assert.ok(pos, 'position opened');
  assert.equal(pos.amount, '1000000'); // 0.1 SOL / 100 lamports
  assert.equal(pos.costSol, 0.1);
  assert.equal(pos.symbol, 'TEST');
  assert.match(alerts.at(-1), /Copied BUY/);
  assert.equal(jupiter.orders[0].taker, undefined, 'practice mode never asks for a real transaction');

  jupiter.prices[MINT] = 200; // price doubled
  await trader.processTx(sellTx(A, MINT, 1000, 500), 's2', [A], Date.now());
  assert.equal(trader.book('practice')[MINT].amount, '500000');
  assert.match(alerts.at(-1), /Copied SELL/);
  assert.match(alerts.at(-1), /\+0\.0500 SOL/);

  await trader.processTx(sellTx(A, MINT, 500, 0), 's3', [A], Date.now());
  assert.equal(trader.book('practice')[MINT], undefined, 'position closed');
  const st = store.data.stats.practice;
  assert.ok(Math.abs(st.realizedSol - 0.1) < 1e-9);
  assert.equal(st.wins, 1);
  assert.equal(st.buys, 1);
  assert.equal(st.sells, 2);
  assert.match(alerts.at(-1), /Position closed/);
});

test('the same trade is only copied once, even if it is reported twice', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const { trader, rpc, jupiter } = setup();
  await trader.addWallet(A, 'a');
  rpc.txs.set('dup', buyTx(A, MINT));
  await Promise.all([trader.onSignature('dup', A), trader.onSignature('dup', A)]);
  assert.equal(jupiter.orders.length, 1);
});

test('skips buys that are too small, when paused, when holding already, and over the limits', async () => {
  const A = randomAddress();
  const { trader, jupiter, alerts } = setup({ defaults: { maxOpenPositions: 2, dailyLimitSol: 0.25 } });
  await trader.addWallet(A, 'a');

  await trader.processTx(buyTx(A, randomAddress(), { sol: 0.01 }), 'tiny', [A], Date.now());
  assert.equal(jupiter.orders.length, 0, 'tiny trader buy ignored');

  trader.setPaused(true);
  await trader.processTx(buyTx(A, randomAddress()), 'p', [A], Date.now());
  assert.equal(jupiter.orders.length, 0, 'paused');
  trader.setPaused(false);

  const M1 = randomAddress();
  await trader.processTx(buyTx(A, M1), 'b1', [A], Date.now());
  await trader.processTx(buyTx(A, M1), 'b1again', [A], Date.now());
  assert.equal(jupiter.orders.length, 1, 'already holding');

  await trader.processTx(buyTx(A, randomAddress()), 'b2', [A], Date.now());
  assert.equal(Object.keys(trader.book()).length, 2);

  await trader.processTx(buyTx(A, randomAddress()), 'b3', [A], Date.now());
  assert.equal(Object.keys(trader.book()).length, 2, 'max positions');
  assert.match(alerts.at(-1), /max/);

  await trader.sellPosition('practice', M1, 1, 'test');
  await trader.processTx(buyTx(A, randomAddress()), 'b4', [A], Date.now());
  assert.equal(Object.keys(trader.book()).length, 1, 'daily limit (0.2 spent + 0.1 > 0.25)');
  assert.match(alerts.at(-1), /Daily limit/);
  const n = alerts.length;
  await trader.processTx(buyTx(A, randomAddress()), 'b5', [A], Date.now());
  assert.equal(alerts.length, n, 'limit warning is only sent once a day');
});

test('buys happening at the same moment still respect max positions', async () => {
  const A = randomAddress();
  const { trader, jupiter } = setup({ defaults: { maxOpenPositions: 2 } });
  await trader.addWallet(A, 'a');
  const realOrder = jupiter.order.bind(jupiter);
  jupiter.order = async (args) => {
    await new Promise((r) => setTimeout(r, 30));
    return realOrder(args);
  };
  await Promise.all([1, 2, 3, 4].map((i) => trader.processTx(buyTx(A, randomAddress()), `c${i}`, [A], Date.now())));
  assert.equal(Object.keys(trader.book()).length, 2);
});

test('only the wallet we copied can trigger the sell', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const B = randomAddress();
  const { trader } = setup();
  await trader.addWallet(A, 'a');
  await trader.addWallet(B, 'b');
  await trader.processTx(buyTx(A, MINT), 'a1', [A], Date.now());
  await trader.processTx(buyTx(B, MINT), 'b1', [B], Date.now());
  await trader.processTx(sellTx(B, MINT, 1000, 0), 'b2', [B], Date.now());
  assert.ok(trader.book()[MINT], 'B selling does not close the position copied from A');
  await trader.processTx(sellTx(A, MINT, 1000, 0), 'a2', [A], Date.now());
  assert.equal(trader.book()[MINT], undefined);
});

test('a sell that arrives while the buy is still running waits for it', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const { trader, jupiter } = setup();
  await trader.addWallet(A, 'a');
  const realOrder = jupiter.order.bind(jupiter);
  jupiter.order = async (args) => {
    await new Promise((r) => setTimeout(r, 50));
    return realOrder(args);
  };
  await Promise.all([trader.processTx(buyTx(A, MINT), 'b', [A], Date.now()), trader.processTx(sellTx(A, MINT, 1000, 0), 's', [A], Date.now())]);
  assert.equal(trader.book()[MINT], undefined, 'bought, then sold');
  assert.equal(trader.state.stats.practice.sells, 1);
});

// R1.3 requirement change (approved): the live lock refuses live buys at the top of doBuy and live sales
// in sellPosition/doSell. These tests used to execute the live buy and sale through stand-ins; now they
// prove nothing live runs (0 stand-in calls, 0 orders, 0 RPC lookups), and keep the amount and record
// checks through the pure buildPosition and liveSaleAmount. Execution and retries are tested in R4.
test('live path (R1.3 live lock): the live buy is refused before any side effect; the sale is blocked; amounts and records stay covered by the pure functions', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const kp = addressOnlyWallet();
  const { trader, jupiter, rpc, alerts } = setup({ keypair: kp, prices: { [MINT]: 100 } });
  trader.sellRetryMs = 1;
  const swaps = liveStandIn(trader, { quote: quoteFrom(jupiter) });
  await trader.addWallet(A, 'a');
  await trader.refreshBalance();
  let infoLookups = 0;
  const realInfo = rpc.getTokenInfo.bind(rpc);
  rpc.getTokenInfo = (...x) => (infoLookups++, realInfo(...x));

  await liveBuy(trader, A, buyTx(A, MINT), 'b');
  assert.equal(trader.state.mode, 'practice', 'the bot never left practice');
  assert.equal(trader.book('live')[MINT], undefined, 'no live position');
  assert.equal(swaps.length, 0, 'no live buy request');
  assert.equal(jupiter.orders.length, 0, 'no order of any kind');
  assert.equal(infoLookups, 0, 'refused before the first side effect');
  assert.ok(!alerts.some((a) => /Bot spent|Copied BUY/.test(a)));

  // The record a live buy would make (pure): the same fields as before, plus the buying wallet.
  const ev = detectSwaps(buyTx(A, MINT), A).find((e) => e.side === 'buy');
  const pos = buildPosition({ mode: 'live', ev, result: { signature: 'standin_1', inAmount: 100_000_000n, outAmount: 1_000_000n }, info: null, owner: A, signature: 'b', now: 1, gap: 0, traderPrice: null, wallet: kp.address });
  assert.equal(pos.buyTx, 'standin_1');
  assert.equal(pos.costSol, 0.1, '0.1 SOL in lamports');
  assert.equal(pos.amount, '1000000');
  assert.equal(pos.buyWallet, kp.address);

  // A live position (prepared) and a copied sale: blocked; what it would sell is computed, not sold.
  trader.book('live')[MINT] = pos;
  rpc.tokenBalances.set(`${kp.address}:${MINT}`, 999_000n); // a bit less than recorded (e.g. token fee)
  await trader.processTx(sellTx(A, MINT, 1000, 0), 's', [A], Date.now());
  assert.equal(swaps.length, 0, 'no live sale request');
  assert.equal(trader.book('live')[MINT], pos, 'the position is kept, unchanged');
  assert.equal(liveSaleAmount({ fraction: 1, posAmount: BigInt(pos.amount), onChain: 999_000n }), 999_000n, 'it would sell what the wallet really holds');
  assert.equal(liveSaleAmount({ fraction: 1, posAmount: BigInt(pos.amount), onChain: null }), 1_000_000n, 'or the recorded amount if the balance could not be read');
  assert.equal(trader.state.walletRecovery.blockedExits[0].kind, 'copied');
  assert.equal(trader.state.mode, 'practice');
});

test('live path (R1.3 live lock): a buy is refused before it could have an unknown result; the recovered-buy record stays covered by buildPosition', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const kp = addressOnlyWallet();
  const { trader, jupiter, rpc, alerts } = setup({ keypair: kp });
  trader.recoverWaitMs = 5;
  await trader.addWallet(A, 'a');
  const swaps = liveStandIn(trader);
  let recovers = 0;
  trader.recoverUnknownBuy = async () => (recovers++, null);
  rpc.tokenBalances.set(`${kp.address}:${MINT}`, 4242n);
  await liveBuy(trader, A, buyTx(A, MINT), 'b');
  assert.equal(swaps.length, 0, 'no buy request');
  assert.equal(jupiter.orders.length, 0);
  assert.equal(recovers, 0, 'nothing to recover: nothing was sent');
  assert.equal(trader.book('live')[MINT], undefined);
  assert.ok(!alerts.some((a) => /Copied BUY|Couldn't copy/.test(a)));
  // What a recovered buy (tokens arrived, no signature) is recorded as (pure).
  const ev = detectSwaps(buyTx(A, MINT), A).find((e) => e.side === 'buy');
  const pos = buildPosition({ mode: 'live', ev, result: { signature: null, inAmount: 100_000_000n, outAmount: 4242n }, info: null, owner: A, signature: 'b', now: 1, gap: null, traderPrice: null, wallet: kp.address });
  assert.equal(pos.amount, '4242');
  assert.equal(pos.buyTx, null);
  assert.equal(pos.buyWallet, kp.address);
  assert.equal(trader.state.mode, 'practice');
});

test('live path (bot stays in practice): refuses to buy when the wallet would drop below the fee reserve', async () => {
  const kp = addressOnlyWallet();
  const A = randomAddress();
  const { trader, rpc, jupiter, alerts } = setup({ keypair: kp });
  const swaps = liveStandIn(trader);
  await trader.addWallet(A, 'a');
  rpc.lamports = 100_000_000n; // 0.1 SOL
  await trader.refreshBalance();
  let doBuys = 0;
  const realDoBuy = trader.doBuy.bind(trader);
  trader.doBuy = (...x) => (doBuys++, realDoBuy(...x));
  await liveBuy(trader, A, buyTx(A, randomAddress()), 'b');
  assert.equal(doBuys, 0, 'refused before doBuy (and doBuy would refuse live anyway)');
  assert.equal(jupiter.orders.length, 0);
  assert.equal(swaps.length, 0);
  assert.match(alerts.at(-1), /Not enough SOL/);
  assert.equal(trader.state.mode, 'practice');
});

test('stop-loss and take-profit close positions', async () => {
  const M1 = randomAddress();
  const M2 = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, alerts } = setup({ prices: { [M1]: 100, [M2]: 100 }, defaults: { stopLossPct: 40, takeProfitPct: 100 } });
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, M1), 'b1', [A], Date.now());
  await trader.processTx(buyTx(A, M2), 'b2', [A], Date.now());
  jupiter.prices[M1] = 50; // -50%
  jupiter.prices[M2] = 250; // +150%
  await trader.checkExits();
  assert.deepEqual(Object.keys(trader.book()), []);
  assert.ok(alerts.some((a) => /stop-loss hit/.test(a)));
  assert.ok(alerts.some((a) => /take-profit hit/.test(a)));
});

test('reconcile sells positions the trader no longer holds (missed while offline)', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  let now = Date.now();
  const { trader, rpc } = setup();
  trader.now = () => now;
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, MINT), 'b', [A], now);
  rpc.tokenBalances.set(`${A}:${MINT}`, 5n);
  now += 5 * 60_000;
  await trader.reconcile();
  assert.ok(trader.book()[MINT], 'trader still holds → keep');
  rpc.tokenBalances.set(`${A}:${MINT}`, 0n);
  await trader.reconcile();
  assert.equal(trader.book()[MINT], undefined);
});

test('watch list includes USDC token accounts (needed for Fomo traders)', async () => {
  const A = randomAddress();
  const usdc = randomAddress();
  const { trader, rpc } = setup();
  rpc.tokenAccounts.set(A, [usdc]);
  let emitted = null;
  trader.on('watch', (m) => (emitted = m));
  await trader.addWallet(A, 'fomo guy');
  assert.equal(emitted.get(A), A);
  assert.equal(emitted.get(usdc), A);
  assert.equal(trader.findWallet('FOMO GUY'), A);
  trader.removeWallet(A);
  assert.equal(emitted.size, 0);
});

test('daily spend resets at midnight in the configured time zone', async () => {
  const { trader } = setup();
  let now = Date.parse('2026-11-21T19:59:00Z'); // 23:59 in Tbilisi (UTC+4)
  trader.now = () => now;
  trader.daily().spent.practice = 0.9;
  now = Date.parse('2026-11-21T20:01:00Z'); // 00:01 next day in Tbilisi
  assert.equal(trader.daily().spent.practice, 0);
  assert.equal(trader.daily().date, '2026-11-22');
});

test('a trade that cannot be read from the blockchain is reported once, not silently dropped', async () => {
  const { rpc, alerts, trader } = setup();
  const W = randomAddress();
  await trader.addWallet(W, 'niu<niu>');
  rpc.lastReadError = 'Transaction version (1) is not supported';
  rpc.lastReadErrorAt = Date.now() + 60_000; // the error happened while waiting
  await trader.onSignature('SIG1', W);
  await trader.onSignature('SIG2', W);
  const warn = alerts.filter((a) => a.includes("couldn't read it"));
  assert.equal(warn.length, 1);
  assert.match(warn[0], /niu&lt;niu&gt;/);
  assert.match(warn[0], /version \(1\)/);
});

// ---------------------------------------------------------------- v4.1 protections

const ON = { maxChasePct: 15, safetyChecks: 1 };
const cleanMint = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 });

test('no chasing: skips a copy when the price already ran away from the trader, copies when it is close', async () => {
  // The trader pays 1 SOL (+ account rent) for 1,000,000 units: about 1002 lamports per unit.
  const FAR = randomAddress();
  const NEAR = randomAddress();
  const A = randomAddress();
  const { trader, jupiter, rpc, alerts } = setup({ prices: { [FAR]: 1300, [NEAR]: 1100 }, defaults: ON });
  rpc.getMintInfo = cleanMint;
  await trader.addWallet(A, 'king');

  await trader.processTx(buyTx(A, FAR), 'far', [A], Date.now());
  assert.equal(trader.book()[FAR], undefined, '+30% vs the trader: skipped');
  const skip = alerts.find((a) => /Skipped/.test(a));
  assert.match(skip, /king/);
  assert.match(skip, /\+29\.7% higher than what they paid/);
  assert.equal(trader.state.skips.at(-1).mint, FAR);
  assert.equal(trader.state.stats.practice.skipped, 1);
  assert.equal(trader.state.history.length, 0, 'skips are not trades');

  await trader.processTx(buyTx(A, NEAR), 'near', [A], Date.now());
  const pos = trader.book()[NEAR];
  assert.ok(pos, '+10% vs the trader: copied');
  assert.equal(pos.entryGapPct, 9.8);
  assert.match(alerts.at(-1), /Copied BUY/);
  assert.match(alerts.at(-1), /price \+9\.8% vs theirs/);
  assert.equal(trader.state.history.at(-1).gapPct, 9.8);
  assert.ok(trader.state.history.at(-1).lagSec >= 0);

  // Turning the rule off (0) copies even a big jump.
  trader.state.overrides.maxChasePct = 0;
  const FAR2 = randomAddress();
  jupiter.prices[FAR2] = 5000;
  await trader.processTx(buyTx(A, FAR2), 'far2', [A], Date.now());
  assert.ok(trader.book()[FAR2]);
});

test('scam filter: skips coins that can be frozen, printed, taken or taxed; buys clean ones', async () => {
  const A = randomAddress();
  const { trader, rpc, alerts } = setup({ defaults: ON });
  await trader.addWallet(A, 'a');
  const cases = [
    [{ freezeAuthority: randomAddress() }, /can freeze your tokens/],
    [{ mintAuthority: randomAddress() }, /can still print more/],
    [{ extensions: ['permanentDelegate'] }, /can take the tokens out of any wallet/],
    [{ extensions: ['transferHook'] }, /can block selling/],
    [{ extensions: ['transferFeeConfig'], transferFeeBps: 1000 }, /10% fee every time it moves/],
  ];
  const infos = new Map();
  rpc.getMintInfo = async (m) => infos.get(m) ?? (await cleanMint());
  for (const [i, [bad, why]] of cases.entries()) {
    const M = randomAddress();
    infos.set(M, { ...(await cleanMint()), extensions: [], ...bad });
    await trader.processTx(buyTx(A, M), `bad${i}`, [A], Date.now());
    assert.equal(trader.book()[M], undefined, `skipped: ${why}`);
    assert.match(alerts.at(-1), why);
    assert.match(alerts.at(-1), /scam filter/);
  }
  // A small transfer fee (1%) is fine, and so is a clean coin.
  const OK1 = randomAddress();
  infos.set(OK1, { ...(await cleanMint()), extensions: ['transferFeeConfig'], transferFeeBps: 100 });
  await trader.processTx(buyTx(A, OK1), 'ok1', [A], Date.now());
  assert.ok(trader.book()[OK1]);
  const OK2 = randomAddress();
  await trader.processTx(buyTx(A, OK2), 'ok2', [A], Date.now());
  assert.ok(trader.book()[OK2]);

  // Step 2 (approved 9 Dec, fails closed): if the blockchain can't be read (after one retry), the coin
  // NEEDS REVIEW and is not copied. (Before Step 2 this copied it.)
  trader.scamRetryMs = 1;
  rpc.getMintInfo = async () => {
    throw new Error('rate limited');
  };
  const OK3 = randomAddress();
  await trader.processTx(buyTx(A, OK3), 'ok3', [A], Date.now());
  assert.equal(trader.book()[OK3], undefined);
  assert.match(alerts.at(-1), /scam filter: NEEDS REVIEW: the token couldn't be read \(rate limited\)/);
});

test('scam filter: skips coins that cannot be sold back, or only at a big loss', async () => {
  const A = randomAddress();
  const { trader, jupiter, rpc, alerts } = setup({ defaults: { ...ON, maxOpenPositions: 10 } });
  rpc.getMintInfo = cleanMint;
  await trader.addWallet(A, 'a');
  const realQuote = jupiter.quoteOut.bind(jupiter);

  const NOROUTE = randomAddress();
  jupiter.quoteOut = async (inp, out, amt) => {
    if (inp === NOROUTE) throw Object.assign(new Error('Jupiter: Could not find any route'), { status: 400, retryable: false });
    return realQuote(inp, out, amt);
  };
  await trader.processTx(buyTx(A, NOROUTE), 'nr', [A], Date.now());
  assert.equal(trader.book()[NOROUTE], undefined);
  assert.match(alerts.at(-1), /no way to sell it back \(Could not find any route\)/);

  const TAXED = randomAddress();
  jupiter.quoteOut = async (inp, out, amt) => (inp === TAXED ? (await realQuote(inp, out, amt)) / 2n : realQuote(inp, out, amt));
  await trader.processTx(buyTx(A, TAXED), 'tx', [A], Date.now());
  assert.equal(trader.book()[TAXED], undefined);
  assert.match(alerts.at(-1), /selling right back would lose 50%/);

  // Step 2 (fails closed): Jupiter still busy (429) after one retry: NEEDS REVIEW, not copied.
  // (Before Step 2 this copied it.)
  trader.scamRetryMs = 1;
  const BUSY = randomAddress();
  jupiter.quoteOut = async (inp, out, amt) => {
    if (inp === BUSY) throw Object.assign(new Error('Jupiter: rate limited'), { status: 429, retryable: true });
    return realQuote(inp, out, amt);
  };
  await trader.processTx(buyTx(A, BUSY), 'busy', [A], Date.now());
  assert.equal(trader.book()[BUSY], undefined);
  assert.match(alerts.at(-1), /scam filter: NEEDS REVIEW: no sell-back price could be checked \(rate limited\)/);

  // Only one "Skipped" message per token per day, even if the trader buys it again.
  const before = alerts.length;
  jupiter.quoteOut = async (inp, out, amt) => (inp === TAXED ? 1n : realQuote(inp, out, amt));
  await trader.processTx(buyTx(A, TAXED), 'tx2', [A], Date.now());
  assert.equal(alerts.length, before);
  assert.equal(trader.state.stats.practice.skipped, 4);
});

test('live path with all checks on (R1.3 live lock): no live order is fetched, checked or used (order reuse: R4)', async () => {
  const MINT = randomAddress();
  const A = randomAddress();
  const kp = addressOnlyWallet();
  const { trader, jupiter, rpc } = setup({ keypair: kp, prices: { [MINT]: 1000 }, defaults: ON });
  rpc.getMintInfo = cleanMint;
  const swaps = liveStandIn(trader, { quote: quoteFrom(jupiter) });
  await trader.addWallet(A, 'a');
  await trader.refreshBalance();
  await liveBuy(trader, A, buyTx(A, MINT), 'b');
  assert.equal(trader.book('live')[MINT], undefined);
  assert.equal(jupiter.orders.filter((o) => o.taker).length, 0, 'no order for the bot wallet');
  assert.equal(jupiter.orders.length, 0, 'not even a price check or sell-back quote');
  assert.equal(swaps.length, 0);
  const FAR = randomAddress();
  jupiter.prices[FAR] = 2000;
  await liveBuy(trader, A, buyTx(A, FAR), 'far');
  assert.equal(trader.book('live')[FAR], undefined);
  assert.equal(swaps.length, 0, 'no live trade');
  assert.equal(trader.state.mode, 'practice');
});

test('trailing stop: sells after a coin rises and then falls from its peak; not before it is up 20%', async () => {
  const A = randomAddress();
  const UP = randomAddress();
  const MEH = randomAddress();
  const { trader, jupiter, alerts } = setup({ prices: { [UP]: 1000, [MEH]: 1000 }, defaults: { trailingStopPct: 30 } });
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, UP), 'u', [A], Date.now());
  await trader.processTx(buyTx(A, MEH), 'm', [A], Date.now());

  // UP doubles (peak), MEH is up only 10%.
  jupiter.prices[UP] = 2000; // lamports per unit: the price doubled
  jupiter.prices[MEH] = 1100;
  await trader.checkExits();
  assert.ok(trader.book()[UP] && trader.book()[MEH], 'nothing sold at the top');
  assert.ok(Math.abs(trader.book()[UP].peakSol - 0.2) < 1e-6);

  // UP falls 35% from its peak (still +30% overall): sell and keep the profit.
  // MEH drops to -30%: the trailing stop never started (it never got to +20%), so it stays.
  jupiter.prices[UP] = 1300;
  jupiter.prices[MEH] = 700;
  await trader.checkExits();
  assert.equal(trader.book()[UP], undefined);
  assert.match(alerts.find((a) => /trailing stop/.test(a)), /fell -35\.0% from its peak \(\+100\.0%\); now \+30\.0%/);
  assert.ok(trader.state.stats.practice.realizedSol > 0.029);
  assert.ok(trader.book()[MEH], 'not armed: kept');
});

test('scorecards: each copied wallet gets its own profit, wins/losses and skips', async () => {
  const A = randomAddress();
  const B = randomAddress();
  const UP = randomAddress();
  const DOWN = randomAddress();
  const FAR = randomAddress();
  const { trader, jupiter } = setup({ prices: { [UP]: 1000, [DOWN]: 1000, [FAR]: 5000 }, defaults: { maxChasePct: 15 } });
  await trader.addWallet(A, 'winner');
  await trader.addWallet(B, 'loser');
  await trader.processTx(buyTx(A, UP), 'a1', [A], Date.now());
  await trader.processTx(buyTx(B, DOWN), 'b1', [B], Date.now());
  await trader.processTx(buyTx(B, FAR), 'b2', [B], Date.now()); // price ran away: skipped
  jupiter.prices[UP] = 1500;
  jupiter.prices[DOWN] = 500;
  await trader.processTx(sellTx(A, UP, 1_000_000, 0), 'a2', [A], Date.now());
  await trader.processTx(sellTx(B, DOWN, 1_000_000, 0), 'b3', [B], Date.now());
  const sa = trader.state.walletStats.practice[A];
  const sb = trader.state.walletStats.practice[B];
  assert.deepEqual({ ...sa, realizedSol: Math.round(sa.realizedSol * 1e4) / 1e4 }, { buys: 1, sells: 1, realizedSol: 0.05, wins: 1, losses: 0, skipped: 0, streak: 0 });
  assert.deepEqual({ ...sb, realizedSol: Math.round(sb.realizedSol * 1e4) / 1e4 }, { buys: 1, sells: 1, realizedSol: -0.05, wins: 0, losses: 1, skipped: 1, streak: 1 });
  assert.equal(trader.state.walletStats.live[A], undefined, 'live mode is kept separate');
});

test('daily summary: counts only today (local time), names the best trader, sends once at the evening hour', async () => {
  let now = Date.parse('2026-11-22T16:30:00Z'); // 20:30 in Tbilisi
  const alerts = [];
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), notify: async (t) => alerts.push(t), log: quietLog, defaults: DEFAULTS, now: () => now, summaryHour: 21 });
  const A = randomAddress();
  const B = randomAddress();
  await trader.addWallet(A, 'niuniu');
  await trader.addWallet(B, 'mid');
  const today = Date.parse('2026-11-22T10:00:00Z');
  const yesterday = Date.parse('2026-11-21T10:00:00Z');
  trader.state.history.push(
    { t: yesterday, mode: 'practice', side: 'sell', mint: 'X', sol: 1, pnlSol: 5, source: A },
    { t: today, mode: 'practice', side: 'buy', mint: 'M1', sol: 0.1, source: A },
    { t: today, mode: 'practice', side: 'buy', mint: 'M2', sol: 0.1, source: B },
    { t: today + 1000, mode: 'practice', side: 'sell', mint: 'M1', sol: 0.18, pnlSol: 0.08, source: A },
    { t: today + 2000, mode: 'practice', side: 'sell', mint: 'M2', sol: 0.07, pnlSol: -0.03, source: B },
    { t: today, mode: 'live', side: 'buy', mint: 'L', sol: 0.1, source: A },
  );
  trader.state.skips.push(
    { t: today, mode: 'practice', mint: 'S1', source: A, reason: 'scam filter: its creator can freeze your tokens' },
    { t: today, mode: 'practice', mint: 'S2', source: A, reason: 'the price is already +40.0% higher than what they paid (your limit is +15%)' },
    { t: yesterday, mode: 'practice', mint: 'S3', source: A, reason: 'scam filter: old' },
  );
  const r = trader.todayReport();
  assert.equal(r.date, '2026-11-22');
  assert.equal(r.buys, 2);
  assert.equal(r.sells, 2);
  assert.ok(Math.abs(r.closedPnlSol - 0.05) < 1e-9);
  assert.equal(r.winners, 1);
  assert.equal(r.skipped, 2);
  assert.deepEqual(r.skipReasons, { 'scam filter': 1, 'price ran away': 1 });
  assert.equal(r.best.name, 'niuniu');
  assert.equal(r.worst.name, 'mid');

  await trader.maybeSendSummary();
  assert.equal(alerts.length, 0, 'not before 21:00');
  now = Date.parse('2026-11-22T17:05:00Z'); // 21:05 in Tbilisi
  await trader.maybeSendSummary();
  await trader.maybeSendSummary();
  const sent = alerts.filter((a) => /Today/.test(a));
  assert.equal(sent.length, 1, 'sent once');
  assert.match(sent[0], /Copied 2 buys and 2 sells · skipped 2 on purpose/);
  assert.match(sent[0], /Closed profit today: <b>\+0\.0500 SOL<\/b>/);
  assert.match(sent[0], /Best trader today: <b>niuniu<\/b>/);
  assert.match(sent[0], /Worst: <b>mid<\/b>/);
  assert.match(sent[0], /1× scam filter, 1× price ran away/);

  // A quiet day, and the summary switched off.
  now = Date.parse('2026-11-24T17:05:00Z');
  assert.match(trader.todayText(), /A quiet day/);
  trader.summaryHour = -1;
  await trader.maybeSendSummary();
  assert.equal(alerts.filter((a) => /Today/.test(a)).length, 1);
});

test('daily loss limit: after losing the limit today, no new buys until tomorrow; sells still work', async () => {
  let now = Date.parse('2026-11-22T08:00:00Z');
  const alerts = [];
  const jupiter = new FakeJupiter();
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults: { ...DEFAULTS, dailyLossLimitSol: 0.08, maxOpenPositions: 10 }, now: () => now });
  const A = randomAddress();
  await trader.addWallet(A, 'a');
  const [M1, M2, M3, M4] = [randomAddress(), randomAddress(), randomAddress(), randomAddress()];
  for (const m of [M1, M2, M3, M4]) jupiter.prices[m] = 1000;
  await trader.processTx(buyTx(A, M1), 'b1', [A], now);
  await trader.processTx(buyTx(A, M2), 'b2', [A], now);
  jupiter.prices[M1] = 500; // -50%: lose 0.05
  await trader.processTx(sellTx(A, M1, 1_000_000, 0), 's1', [A], now);
  await trader.processTx(buyTx(A, M3), 'b3', [A], now);
  assert.ok(trader.book()[M3], 'lost 0.05 < 0.08: still buying');
  jupiter.prices[M2] = 600; // -40%: lose 0.04 more → 0.09 today
  await trader.processTx(sellTx(A, M2, 1_000_000, 0), 's2', [A], now);
  await trader.processTx(buyTx(A, M4), 'b4', [A], now);
  assert.equal(trader.book()[M4], undefined, 'limit reached: no new buy');
  assert.match(alerts.at(-1), /Daily loss limit reached/);
  assert.match(alerts.at(-1), /lost 0\.0900 SOL/);
  assert.equal(trader.todayReport().lossLimitHit, true);
  // Sells are still copied.
  await trader.processTx(sellTx(A, M3, 1_000_000, 0), 's3', [A], now);
  assert.equal(trader.book()[M3], undefined);
  // Next day: buying again.
  now = Date.parse('2026-11-23T08:00:00Z');
  await trader.processTx(buyTx(A, M4), 'b5', [A], now);
  assert.ok(trader.book()[M4]);
});

test('losing traders are pointed out in the summary (5+ closed trades, under 35% winners, overall loss)', async () => {
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter: new FakeJupiter(), log: quietLog, defaults: DEFAULTS });
  const [A, B, C] = [randomAddress(), randomAddress(), randomAddress()];
  await trader.addWallet(A, 'bad<guy>');
  await trader.addWallet(B, 'good');
  await trader.addWallet(C, 'new');
  trader.state.walletStats.practice[A] = { buys: 6, sells: 6, realizedSol: -0.2, wins: 1, losses: 5, skipped: 0 };
  trader.state.walletStats.practice[B] = { buys: 6, sells: 6, realizedSol: 0.3, wins: 4, losses: 2, skipped: 0 };
  trader.state.walletStats.practice[C] = { buys: 2, sells: 2, realizedSol: -0.1, wins: 0, losses: 2, skipped: 0 };
  assert.deepEqual(trader.losingWallets().map((w) => w.name), ['bad<guy>']);
  assert.match(trader.todayText(), /Think about removing <b>bad&lt;guy&gt;<\/b>: copying them lost 5 of 6 trades \(-0\.2000 SOL so far\)/);
  assert.deepEqual(trader.todayReport().losingWallets, ['bad<guy>']);
});

test('per-wallet buy size: a wallet can have its own size; 0 goes back to normal; it survives re-adding', async () => {
  const A = randomAddress();
  const B = randomAddress();
  const [M1, M2, M3] = [randomAddress(), randomAddress(), randomAddress()];
  const { trader, jupiter } = setup({ prices: { [M1]: 1000, [M2]: 1000, [M3]: 1000 } });
  await trader.addWallet(A, 'best');
  await trader.addWallet(B, 'new');
  assert.equal(trader.setWalletBuySol(A, 0.25), 0.25);
  assert.throws(() => trader.setWalletBuySol(A, -1), /between/);
  assert.throws(() => trader.setWalletBuySol(A, 'abc'), /between/);
  assert.throws(() => trader.setWalletBuySol(randomAddress(), 1), /Not copying/);
  await trader.processTx(buyTx(A, M1), 'a', [A], Date.now());
  await trader.processTx(buyTx(B, M2), 'b', [B], Date.now());
  assert.equal(trader.book()[M1].costSol, 0.25);
  assert.equal(trader.book()[M2].costSol, 0.1, 'others keep the normal size');
  await trader.addWallet(A, 'best renamed');
  assert.equal(trader.state.wallets[A].buySol, 0.25, 'kept when the wallet is renamed');
  assert.equal(trader.setWalletBuySol(A, 0), null);
  await trader.processTx(buyTx(A, M3), 'c', [A], Date.now());
  assert.equal(trader.book()[M3].costSol, 0.1);
  assert.ok(jupiter.orders.some((o) => o.amount === 250_000_000n));
});

test('a coin that cannot be sold: automatic exits back off and report once per 30 min; manual sells always report', async () => {
  let now = 1_000_000;
  const alerts = [];
  const jupiter = new FakeJupiter();
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults: { ...DEFAULTS, stopLossPct: 50 }, now: () => now });
  const M = randomAddress();
  trader.state.positions.practice[M] = { mint: M, amount: '1000', costSol: 0.1, source: 'X', openedAt: 0, decimals: 6 };
  jupiter.quoteOut = async () => 1000n; // worth almost nothing: stop-loss wants to sell…
  let attempts = 0;
  const realOrder = jupiter.order.bind(jupiter);
  let broken = true;
  jupiter.order = async (a) => {
    attempts++;
    if (broken) throw Object.assign(new Error('Jupiter: Could not find any route'), { status: 400, retryable: false });
    return realOrder(a);
  };
  const failures = () => alerts.filter((a) => /failed/.test(a)).length;

  for (let i = 0; i < 15; i++) {
    await trader.checkExits(); // every 20 s for 5 minutes
    now += 20_000;
  }
  assert.equal(failures(), 1, 'one message, not 15');
  assert.ok(attempts >= 2 && attempts <= 3, `backed off (tried ${attempts} times in 5 minutes)`);
  assert.match(alerts.find((a) => /failed/.test(a)), /keep trying by myself/);

  // A sell you ask for yourself is always tried and always reported.
  await trader.sellPosition('practice', M, 1, 'you sold it with /sell');
  assert.equal(failures(), 2);
  assert.match(alerts.at(-1), /Try again with \/sell/);

  // Half an hour later the automatic check may report again.
  now += 31 * 60_000;
  await trader.checkExits();
  assert.equal(failures(), 3);

  // When selling works again, the position closes and the failure record is gone.
  broken = false;
  now += 31 * 60_000;
  jupiter.quoteOut = async () => 1000n;
  await trader.checkExits();
  assert.equal(trader.book()[M], undefined);
});

test('take-profit ladder: sells half once at +X%, keeps the rest, and the trailing stop is not fooled by the half sold', async () => {
  const A = randomAddress();
  const M = randomAddress();
  const { trader, jupiter, alerts } = setup({ prices: { [M]: 1000 }, defaults: { ladderPct: 100, trailingStopPct: 30 } });
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, M), 'b', [A], Date.now());
  jupiter.prices[M] = 1500; // +50%: not yet
  await trader.checkExits();
  assert.equal(trader.book()[M].amount, '100000');
  jupiter.prices[M] = 2100; // +110%: sell half
  await trader.checkExits();
  const pos = trader.book()[M];
  assert.ok(pos, 'half is still held');
  assert.equal(pos.amount, '50000');
  assert.equal(pos.ladderDone, true);
  assert.ok(Math.abs(pos.costSol - 0.05) < 1e-9);
  assert.ok(alerts.some((a) => /take-profit ladder: sold half at \+110\.0%/.test(a)));
  // Same price again: no second ladder sell, and the trailing stop sees no "drop" from the half we sold.
  await trader.checkExits();
  assert.equal(trader.book()[M].amount, '50000');
  // A real 35% fall from the peak still sells the rest.
  jupiter.prices[M] = 1300;
  await trader.checkExits();
  assert.equal(trader.book()[M], undefined);
  assert.ok(trader.state.stats.practice.realizedSol > 0.05);
});

test('auto-pause: a wallet that loses N times in a row stops being copied (sells still copied), and can be resumed', async () => {
  const A = randomAddress();
  const { trader, jupiter, alerts } = setup({ prices: {}, defaults: { autoPauseLosses: 2, maxOpenPositions: 10, dailyLimitSol: 10 } });
  await trader.addWallet(A, 'loser');
  for (let i = 0; i < 2; i++) {
    const M = randomAddress();
    jupiter.prices[M] = 1000;
    await trader.processTx(buyTx(A, M), `b${i}`, [A], Date.now());
    jupiter.prices[M] = 500; // they sell at a loss, we copy it
    await trader.processTx(sellTx(A, M, 1_000_000, 0), `s${i}`, [A], Date.now());
  }
  assert.equal(trader.state.wallets[A].paused, true);
  assert.ok(alerts.some((a) => /Stopped copying loser's buys/.test(a) && /2 in a row/.test(a)));
  const M3 = randomAddress();
  jupiter.prices[M3] = 1000;
  await trader.processTx(buyTx(A, M3), 'b3', [A], Date.now());
  assert.equal(trader.book()[M3], undefined, 'paused wallet: buy not copied');
  trader.resumeWallet(A);
  assert.equal(trader.state.wallets[A].paused, undefined);
  assert.equal(trader.state.walletStats.practice[A].streak, 0);
  await trader.processTx(buyTx(A, M3), 'b4', [A], Date.now());
  assert.ok(trader.book()[M3], 'copied again after resume');
});

test('auto-pause is off by default, and a win resets the losing streak', async () => {
  const A = randomAddress();
  const { trader, jupiter } = setup({ prices: {}, defaults: { maxOpenPositions: 10, dailyLimitSol: 10 } });
  await trader.addWallet(A, 'a');
  for (const [i, exit] of [500, 500, 500].entries()) {
    const M = randomAddress();
    jupiter.prices[M] = 1000;
    await trader.processTx(buyTx(A, M), `b${i}`, [A], Date.now());
    jupiter.prices[M] = exit;
    await trader.processTx(sellTx(A, M, 1_000_000, 0), `s${i}`, [A], Date.now());
  }
  assert.equal(trader.state.wallets[A].paused, undefined, 'off by default');
  assert.equal(trader.state.walletStats.practice[A].streak, 3);
  const W = randomAddress();
  jupiter.prices[W] = 1000;
  await trader.processTx(buyTx(A, W), 'bw', [A], Date.now());
  jupiter.prices[W] = 3000;
  await trader.processTx(sellTx(A, W, 1_000_000, 0), 'sw', [A], Date.now());
  assert.equal(trader.state.walletStats.practice[A].streak, 0);
});

test('smart size and max per coin: good wallets get 1.5x, weak ones 0.5x, and the per-coin cap always wins', async () => {
  const GOOD = randomAddress();
  const BAD = randomAddress();
  const NEW = randomAddress();
  const { trader, jupiter } = setup({ prices: {}, defaults: { smartSize: 1, buySol: 0.2, maxOpenPositions: 10, dailyLimitSol: 10 } });
  await trader.addWallet(GOOD, 'good');
  await trader.addWallet(BAD, 'bad');
  await trader.addWallet(NEW, 'new');
  trader.state.walletStats.practice[GOOD] = { buys: 6, sells: 6, realizedSol: 0.3, wins: 5, losses: 1, skipped: 0 };
  trader.state.walletStats.practice[BAD] = { buys: 6, sells: 6, realizedSol: -0.2, wins: 1, losses: 5, skipped: 0 };
  assert.equal(trader.buySizeFor('practice', GOOD).sol, 0.3);
  assert.equal(trader.buySizeFor('practice', BAD).sol, 0.1);
  assert.equal(trader.buySizeFor('practice', NEW).sol, 0.2, 'fewer than 5 closed trades: normal size');
  const M = randomAddress();
  jupiter.prices[M] = 1000;
  await trader.processTx(buyTx(GOOD, M), 'g', [GOOD], Date.now());
  assert.ok(Math.abs(trader.book()[M].costSol - 0.3) < 1e-9, 'the buy used the bigger size');
  trader.state.overrides.maxCoinSol = 0.25;
  assert.equal(trader.buySizeFor('practice', GOOD).sol, 0.25);
  assert.match(trader.buySizeFor('practice', GOOD).why, /capped at 0\.25 SOL per coin/);
  trader.state.overrides.smartSize = 0;
  assert.equal(trader.buySizeFor('practice', BAD).sol, 0.2, 'smart size off: same size for everyone');
});

test('price samples: one point a minute per open coin, as value ÷ cost, last hour only', async () => {
  const A = randomAddress();
  const M = randomAddress();
  let now = Date.now();
  const store = tmpStore();
  const jupiter = new FakeJupiter({ [M]: 1000 });
  const trader = new CopyTrader({ store, rpc: new FakeRpc(), jupiter, log: quietLog, defaults: DEFAULTS, now: () => now });
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, M), 'b', [A], now);
  for (let i = 0; i < 70; i++) {
    jupiter.prices[M] = 1000 + i * 10;
    now += 60_000;
    await trader.samplePrices();
  }
  const pos = trader.book()[M];
  assert.equal(pos.spark.length, 60, 'keeps the last hour');
  assert.ok(Math.abs(pos.spark.at(-1) - 1.69) < 1e-6);
  now += 10_000;
  await trader.samplePrices();
  assert.equal(pos.spark.length, 60, 'no extra point within the same minute');
});

test('sell retries: a sell that hits a passing Jupiter error is tried again quietly; only a final failure is reported', async () => {
  const A = randomAddress();
  const M = randomAddress();
  const { trader, jupiter, alerts } = setup({ prices: { [M]: 1000 } });
  trader.sellRetryMs = 10;
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, M), 'b', [A], Date.now());
  // Jupiter fails twice, then works: the copied sell still goes through, with no failure message.
  const realOrder = jupiter.order.bind(jupiter);
  let fails = 2;
  jupiter.order = async (o) => (o.inputMint === M && fails-- > 0 ? Promise.reject(Object.assign(new Error('Jupiter: HTTP 429'), { status: 429 })) : realOrder(o));
  await trader.processTx(sellTx(A, M, 100_000, 0), 's', [A], Date.now());
  assert.equal(trader.book()[M], undefined, 'sold on the third try');
  assert.ok(!alerts.some((a) => /Sell of .* failed/.test(a)), 'no failure message for passing errors');
  // A sell that keeps failing is reported once.
  const M2 = randomAddress();
  jupiter.prices[M2] = 1000;
  await trader.processTx(buyTx(A, M2), 'b2', [A], Date.now());
  jupiter.order = async (o) => (o.inputMint === M2 ? Promise.reject(new Error('Jupiter: HTTP 503')) : realOrder(o));
  await trader.sellPosition('practice', M2, 1, 'you sold it', { retries: 2 });
  assert.ok(trader.book()[M2], 'still held');
  assert.equal(alerts.filter((a) => /Sell of .* failed/.test(a)).length, 1, 'one failure message, not three');
});
