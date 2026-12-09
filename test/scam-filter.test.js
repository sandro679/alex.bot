// Step 2 (approved 9 Dec): the scam filter fails closed. Only PASSED is copied; BLOCKED (a known
// danger) and NEEDS REVIEW (couldn't establish safety: missing, stale, unavailable or inconclusive data)
// are refused, each with a recorded reason. Practice only; the tripwire is on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { Rpc } from '../src/rpc.js';
import { judgeMint, judgeSellBack, describeChecks, SAFE_CACHE_MS, MAX_ROUND_TRIP_LOSS, RISKY_EXTENSIONS } from '../src/scam-filter.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const T0 = Date.parse('2026-12-09T12:00:00Z');
const clean = (extra = {}) => ({ isMint: true, program: TOKEN, mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0, ...extra });
const buyTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [10 * SOL - SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, trader, 1_000_000)] });

async function setup({ safetyChecks = 1 } = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  const infos = new Map();
  let mintCalls = 0;
  rpc.getMintInfo = async (m) => {
    mintCalls++;
    const v = infos.has(m) ? infos.get(m) : clean();
    if (typeof v === 'function') return v();
    return v;
  };
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 5, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, safetyChecks };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  trader.scamRetryMs = 1;
  const owner = randomAddress();
  await trader.addWallet(owner, 'tester');
  const coin = (info) => {
    const m = randomAddress();
    jupiter.prices[m] = 1000;
    if (info !== undefined) infos.set(m, info);
    return m;
  };
  const buy = (m, sig = `s${Math.random()}`) => trader.processTx(buyTx(owner, m), sig, [owner], clock);
  const lastSkip = () => trader.state.skips.at(-1);
  return { trader, rpc, jupiter, alerts, infos, coin, buy, lastSkip, owner, mintCalls: () => mintCalls, tick: (ms) => (clock += ms) };
}

// ------------------------------------------------------------------ the rules (unit)

test('S1: the token rules: only a real, clean token passes; known dangers are BLOCKED; anything unclear NEEDS REVIEW', () => {
  assert.equal(judgeMint(clean()).verdict, 'passed');
  assert.equal(judgeMint(clean({ program: TOKEN22, extensions: ['metadataPointer', 'tokenMetadata'] })).verdict, 'passed', 'metadata is harmless');
  assert.equal(judgeMint(clean({ extensions: ['transferFeeConfig'], transferFeeBps: 500 })).verdict, 'passed', 'a 5% fee is the limit');
  const v = (info) => judgeMint(info).verdict;
  // missing / not a token / unknown program
  assert.equal(v(null), 'review');
  assert.equal(v(undefined), 'review');
  assert.equal(v(clean({ isMint: false })), 'review');
  assert.equal(v(clean({ isMint: undefined })), 'review', 'no positive evidence it is a mint');
  assert.equal(v(clean({ program: randomAddress() })), 'review');
  // known dangers
  assert.equal(v(clean({ freezeAuthority: randomAddress() })), 'blocked');
  assert.equal(v(clean({ mintAuthority: randomAddress() })), 'blocked');
  for (const e of Object.keys(RISKY_EXTENSIONS)) assert.equal(v(clean({ program: TOKEN22, extensions: [e] })), 'blocked', e);
  assert.equal(v(clean({ extensions: ['transferFeeConfig'], transferFeeBps: 501 })), 'blocked');
  // inconclusive
  assert.equal(v(clean({ program: TOKEN22, extensions: ['confidentialTransferMint'] })), 'review', 'an unknown extension');
  assert.equal(v(clean({ extensions: null })), 'review');
  assert.equal(v(clean({ transferFeeBps: NaN })), 'review', 'an unreadable fee');
  assert.equal(v(clean({ transferFeeBps: undefined })), 'review');
  assert.equal(v(clean({ extensions: ['transferFeeConfig'], transferFeeBps: null })), 'review', 'an empty fee is not 0% (review L1)');
  assert.equal(v(clean({ transferFeeBps: '' })), 'review');
  assert.equal(v(clean({ transferFeeBps: 1.5 })), 'review');
});

test('S2: the sell-back rule: no quote NEEDS REVIEW, no route is BLOCKED, more than 20% loss is BLOCKED, an unworkable value NEEDS REVIEW', () => {
  assert.equal(judgeSellBack(null, 100).verdict, 'review');
  assert.equal(judgeSellBack({ ok: null, why: 'busy' }, 100).verdict, 'review');
  assert.equal(judgeSellBack({ ok: false, why: 'no route' }, 100).verdict, 'blocked');
  assert.equal(judgeSellBack({ ok: true, tokens: 1n, out: 80n }, 100).verdict, 'passed', 'exactly 20% loss');
  assert.equal(judgeSellBack({ ok: true, tokens: 1n, out: 79n }, 100).verdict, 'blocked');
  assert.equal(judgeSellBack({ ok: true, tokens: 1n, out: 120n }, 100).verdict, 'passed', 'a gain is fine');
  assert.equal(judgeSellBack({ ok: true, tokens: 1n, out: 50n }, 0).verdict, 'review', 'cost unknown');
  assert.equal(judgeSellBack({ ok: true, tokens: 1n, out: 'x' }, 100).verdict, 'review');
  assert.equal(MAX_ROUND_TRIP_LOSS, 0.2);
});

test('S3: reading the mint: a non-mint account is marked, and the higher of the current and scheduled fee is used', async () => {
  const rpc = new Rpc('http://127.0.0.1:1/never', { log: quietLog });
  const answer = (parsed, owner = TOKEN22) => (rpc.call = async () => ({ value: { owner, data: { parsed } } }));
  answer({ type: 'account', info: {} });
  assert.equal((await rpc.getMintInfo('m')).isMint, false);
  answer({ type: 'mint', info: { extensions: [{ extension: 'transferFeeConfig', state: { olderTransferFee: { transferFeeBasisPoints: 100 }, newerTransferFee: { transferFeeBasisPoints: 900 } } }] } });
  const r = await rpc.getMintInfo('m');
  assert.equal(r.isMint, true);
  assert.equal(r.transferFeeBps, 900, 'the scheduled 9% counts, not the current 1%');
  answer({ type: 'mint', info: { extensions: [{ extension: 'transferFeeConfig', state: {} }] } });
  assert.ok(Number.isNaN((await rpc.getMintInfo('m')).transferFeeBps), 'a fee extension without a readable fee');
  answer({ type: 'mint', info: { extensions: [{ extension: 'transferFeeConfig', state: { olderTransferFee: { transferFeeBasisPoints: null }, newerTransferFee: { transferFeeBasisPoints: 100 } } }] } });
  assert.ok(Number.isNaN((await rpc.getMintInfo('m')).transferFeeBps), 'one empty fee makes it unreadable (review L1)');
  for (const ext of [{ extension: 'transferFeeConfig' }, { extension: 'transferFeeConfig', state: null }]) {
    answer({ type: 'mint', info: { extensions: [ext] } });
    assert.ok(Number.isNaN((await rpc.getMintInfo('m')).transferFeeBps), 'a fee extension without a state is unreadable, not 0%');
  }
  answer({ type: 'mint', info: {} });
  assert.equal((await rpc.getMintInfo('m')).transferFeeBps, 0, 'no fee extension: no fee');
  rpc.call = async () => ({ value: null });
  assert.equal(await rpc.getMintInfo('m'), null);
});

// ------------------------------------------------------------------ in the bot (practice)

test('S4: missing data: a token whose account is not found, or is not a token, is not copied (NEEDS REVIEW, with the reason recorded)', async () => {
  const s = await setup();
  const a = s.coin(null);
  await s.buy(a);
  assert.equal(s.trader.book()[a], undefined);
  assert.match(s.lastSkip().reason, /^scam filter: NEEDS REVIEW: the token's account wasn't found$/);
  assert.equal(s.lastSkip().safety.verdict, 'review');
  const b = s.coin(clean({ isMint: false }));
  await s.buy(b);
  assert.equal(s.trader.book()[b], undefined);
  assert.match(s.lastSkip().reason, /the account isn't a token/);
  assert.ok(s.alerts.some((x) => /Skipped.*\n.*NEEDS REVIEW: the token's account wasn't found/.test(x)), 'told in Telegram');
});

test('S5: unavailable services: one retry; still unavailable → not copied. Recovering on the retry → copied (no false positive)', async () => {
  const s = await setup();
  let n = 0;
  const flaky = s.coin(() => {
    n++;
    if (n === 1) throw new Error('timeout');
    return clean();
  });
  await s.buy(flaky);
  assert.ok(s.trader.book()[flaky], 'recovered on the retry: copied');
  const down = s.coin(() => {
    throw new Error('RPC down');
  });
  await s.buy(down);
  assert.equal(s.trader.book()[down], undefined);
  assert.match(s.lastSkip().reason, /NEEDS REVIEW: the token couldn't be read \(RPC down\)/);

  const quote = s.jupiter.quoteOut.bind(s.jupiter);
  const busyOnce = s.coin();
  const busyAlways = s.coin();
  let k = 0;
  s.jupiter.quoteOut = async (inp, out, amt) => {
    if (inp === busyAlways || (inp === busyOnce && k++ === 0)) throw Object.assign(new Error('Jupiter: rate limited'), { status: 429, retryable: true });
    return quote(inp, out, amt);
  };
  await s.buy(busyOnce);
  assert.ok(s.trader.book()[busyOnce], 'Jupiter busy once, then answered: copied');
  await s.buy(busyAlways);
  assert.equal(s.trader.book()[busyAlways], undefined);
  assert.match(s.lastSkip().reason, /NEEDS REVIEW: no sell-back price could be checked \(rate limited\)/);
});

test('S6: stale data: a PASSED token check is reused for at most 60 s; after that the token is read again (and a new danger blocks it)', async () => {
  const s = await setup();
  const m = s.coin(clean());
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'passed');
  const calls = s.mintCalls();
  assert.equal(SAFE_CACHE_MS, 60_000);
  s.tick(60_000 - 1);
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'passed');
  assert.equal(s.mintCalls(), calls, 'within 60 s: reused');
  s.infos.set(m, clean({ extensions: ['transferFeeConfig'], transferFeeBps: 2500 })); // the fee was raised
  s.tick(2);
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'blocked', 'older than 60 s: read again, now blocked');
  assert.equal(s.mintCalls(), calls + 1);
});

test('S7: NEEDS REVIEW is never reused: a token that could not be read is read again next time', async () => {
  const s = await setup();
  let down = true;
  const m = s.coin(() => {
    if (down) throw new Error('down');
    return clean();
  });
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'review');
  down = false;
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'passed');
});

test('S8: suspicious tokens are BLOCKED with the reason recorded: freeze, print, dangerous or unknown extensions, a high fee, no way out, a hidden tax', async () => {
  const s = await setup();
  const cases = [
    [clean({ freezeAuthority: randomAddress() }), /BLOCKED: its creator can freeze your tokens/],
    [clean({ mintAuthority: randomAddress() }), /BLOCKED: its creator can still print more/],
    [clean({ program: TOKEN22, extensions: ['permanentDelegate'] }), /BLOCKED: its creator can take the tokens/],
    [clean({ program: TOKEN22, extensions: ['someNewExtension'] }), /NEEDS REVIEW: it has a token feature the filter doesn't know \(someNewExtension\)/],
    [clean({ extensions: ['transferFeeConfig'], transferFeeBps: 900 }), /BLOCKED: it takes a 9% fee/],
  ];
  for (const [info, re] of cases) {
    const m = s.coin(info);
    await s.buy(m);
    assert.equal(s.trader.book()[m], undefined, String(re));
    assert.match(s.lastSkip().reason, re);
    assert.ok(s.lastSkip().safety.checks, 'the checks are recorded');
  }
  const quote = s.jupiter.quoteOut.bind(s.jupiter);
  const noRoute = s.coin();
  const taxed = s.coin();
  s.jupiter.quoteOut = async (inp, out, amt) => {
    if (inp === noRoute) throw Object.assign(new Error('Jupiter: Could not find any route'), { status: 400, retryable: false });
    if (inp === taxed) return (await quote(inp, out, amt)) / 2n;
    return quote(inp, out, amt);
  };
  await s.buy(noRoute);
  assert.match(s.lastSkip().reason, /BLOCKED: there's no way to sell it back \(Could not find any route\)/);
  await s.buy(taxed);
  assert.match(s.lastSkip().reason, /BLOCKED: selling right back would lose 50%/);
  assert.equal(Object.keys(s.trader.book()).length, 0, 'nothing copied');
});

test('S9: false positives: clean tokens are still copied (plain, Token-2022 with metadata, a 1% fee), each with every check recorded', async () => {
  const s = await setup();
  const plain = s.coin(clean());
  const meta = s.coin(clean({ program: TOKEN22, extensions: ['metadataPointer', 'tokenMetadata', 'groupMemberPointer'] }));
  const fee = s.coin(clean({ program: TOKEN22, extensions: ['transferFeeConfig'], transferFeeBps: 100 }));
  for (const m of [plain, meta, fee]) {
    await s.buy(m);
    const pos = s.trader.book()[m];
    assert.ok(pos, 'copied');
    assert.equal(pos.safety.verdict, 'passed');
    assert.deepEqual(Object.keys(pos.safety.checks), ['program', 'freeze', 'mint', 'extensions', 'fee', 'sellBack']);
    const h = s.trader.state.history.filter((x) => x.mint === m && x.side === 'buy').at(-1);
    assert.equal(h.safety.verdict, 'passed', 'recorded on the buy too');
  }
  assert.equal(s.trader.book()[fee].safety.checks.fee, '1%');
  assert.match(describeChecks(s.trader.book()[plain].safety.checks), /^program: Token · freeze: none · mint: none · extensions: none · fee: 0% · sell-back: [−+]\d+%$/);
  assert.ok(s.alerts.some((x) => /Copied BUY[\s\S]*Scam filter: PASSED \(program: Token · freeze: none/.test(x)), 'the message says why');
});

test('S10: with the scam filter turned off (your setting) a coin is copied and the record says the filter was off', async () => {
  const s = await setup({ safetyChecks: 0 });
  const m = s.coin(clean({ freezeAuthority: randomAddress() }));
  await s.buy(m);
  const pos = s.trader.book()[m];
  assert.ok(pos);
  assert.equal(pos.safety.verdict, 'off');
  assert.match(pos.safety.reason, /scam filter off \(your setting\)/);
  assert.ok(s.alerts.some((x) => /scam filter off \(your setting\)/.test(x)));
});

test('S12 (review H1): the sell-back is checked for the amount really bought, not a smaller early estimate (a thin pool after a price drop)', async () => {
  const s = await setup();
  const m = s.coin();
  s.jupiter.prices[m] = 100; // we pay 100 lamports a unit; the trader paid about 1000 (the price fell 90% since)
  const quote = s.jupiter.quoteOut.bind(s.jupiter);
  const asked = [];
  s.jupiter.quoteOut = async (i, o, a) => (asked.push(a), a > 200_000n ? 1n : quote(i, o, a)); // only 200k units can be sold
  await s.buy(m);
  assert.equal(s.trader.book()[m], undefined, 'not copied');
  assert.match(s.lastSkip().reason, /BLOCKED: selling right back would lose 100%/);
  assert.ok(asked.includes(1_000_000n), 'quoted for the amount the order would buy');
});

test('S13 (review L2, L3): only "no route" means no way out; other refusals NEED REVIEW; an error without a message never crashes', async () => {
  const s = await setup();
  const quote = s.jupiter.quoteOut.bind(s.jupiter);
  const badKey = s.coin();
  const odd = s.coin();
  s.jupiter.quoteOut = async (i, o, a) => {
    if (i === badKey) throw Object.assign(new Error('Jupiter: Invalid API key'), { status: 401, retryable: false });
    if (i === odd) throw Object.assign(Object.create(null), { retryable: false }); // no message at all
    return quote(i, o, a);
  };
  await s.buy(badKey);
  assert.match(s.lastSkip().reason, /NEEDS REVIEW: no sell-back price could be checked \(Invalid API key\)/);
  await s.buy(odd);
  assert.equal(s.trader.book()[odd], undefined);
  assert.equal(s.lastSkip().safety.verdict, 'review');
  assert.match(s.lastSkip().reason, /no sell-back price could be checked \(unknown error\)/);
});

test('S14: a BLOCKED token check is reused for 10 minutes (safe to reuse), then read again', async () => {
  const s = await setup();
  const m = s.coin(clean({ freezeAuthority: randomAddress() }));
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'blocked');
  const calls = s.mintCalls();
  s.tick(10 * 60_000 - 1);
  assert.equal((await s.trader.tokenRisk(m)).verdict, 'blocked');
  assert.equal(s.mintCalls(), calls);
  s.tick(2);
  await s.trader.tokenRisk(m);
  assert.equal(s.mintCalls(), calls + 1);
});

test('S11: LIVE_LOCK stays on', () => {
  assert.equal(LIVE_LOCK, true);
});
