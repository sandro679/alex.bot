// v4.9.0 rug shield: the pure rules (src/rug-guard.js), one check at a time, on made-up transactions and
// on the real ones from 17-18 Dec 2026 (test/fixtures/rug-replay-2026-12.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { encode, decode } from '../src/base58.js';
import { SOL_MINT, detectSwaps } from '../src/parse.js';
import { isOnCurve, isWallet, readTraderBuy, judgeTraderBuy, exposureBlock, crashed, isRugLoss, judgeRugCheck, RUG_DEFAULTS } from '../src/rug-guard.js';
import { makeTx, tb } from './helpers.js';

const SOL = 1_000_000_000;
const REAL = JSON.parse(fs.readFileSync(new URL('./fixtures/rug-replay-2026-12.json', import.meta.url), 'utf8'));
const row = (id) => REAL.rows.find((r) => r.id === id);

/** A normal wallet: a real ed25519 public key. */
function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}
/** A program address the way Solana makes one (sha256 of seeds, bump, program), off the curve. */
function findPda(seeds, program) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Buffer.from([bump]));
    h.update(decode(program));
    h.update(Buffer.from('ProgramDerivedAddress'));
    const a = encode(h.digest());
    if (!isOnCurve(a)) return { address: a, bump };
  }
  return null;
}
const pool = () => findPda([crypto.randomBytes(32)], 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA').address;

/** A trader's buy of `mint`: the trader pays SOL, a pool (or other wallets) hand out the tokens. */
function buyTx({ trader, mint, got, pre = 0n, sellers = [], poolOwner = null, poolGave = 0n, poolSol = 100 }) {
  const keys = [trader, ...sellers.map((s) => s.address), ...(poolOwner ? [poolOwner] : [])];
  const preTok = [tb(1, mint, trader, pre)];
  const postTok = [tb(1, mint, trader, pre + got)];
  let i = 10;
  for (const s of sellers) {
    preTok.push(tb(i, mint, s.address, s.had));
    postTok.push(tb(i++, mint, s.address, s.had - s.sold));
  }
  if (poolOwner) {
    preTok.push(tb(i, mint, poolOwner, 10n ** 15n));
    postTok.push(tb(i++, mint, poolOwner, 10n ** 15n - poolGave));
    preTok.push(tb(i, SOL_MINT, poolOwner, BigInt(Math.round((poolSol - 1) * SOL)), 9));
    postTok.push(tb(i++, SOL_MINT, poolOwner, BigInt(Math.round(poolSol * SOL)), 9));
  }
  const n = keys.length;
  return makeTx({ keys, pre: Array(n).fill(10 * SOL), post: [9 * SOL, ...Array(n - 1).fill(10 * SOL)], preTok, postTok });
}

// ---------------------------------------------------------------- is it a wallet or a program address?

test('R1 curve check: 50 new wallets are wallets; addresses made the way Solana makes program addresses are not', () => {
  for (let i = 0; i < 50; i++) assert.equal(isOnCurve(wallet()), true);
  for (let i = 0; i < 50; i++) assert.equal(isOnCurve(pool()), false);
  assert.equal(isOnCurve('not an address'), false);
  assert.equal(isOnCurve('11111111111111111111111111111111'), true, 'the all-zero key decodes to a curve point (the system program)');
  assert.equal(isWallet(42), false);
});

test('R2 curve check against the real chain: the token accounts it derives are the ones in the 18 Dec transactions', () => {
  // The derivation keeps the first bump whose address is OFF the curve; if the curve check were wrong,
  // these would not come out as the real accounts (one needs bump 252: three on-curve bumps skipped).
  const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
  const T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  const TENEO = 'Geuu6gbdxjmjRMomfnAybs1TSQmUSZt9qeHoPi9gpump';
  const pda = findPda([decode('7RWsYMGumYm9UCSV3VpBLqZf98usFRsMBGdnbTAMFDT'), decode(T22), decode(TENEO)], ATA);
  assert.deepEqual(pda, { address: 'orQJwzP9nDJNEAQHrcRteMvD1ucnhQRw2Tamtigo5Ei', bump: 255 }, "the pool's TENEO account");
  const seller = findPda([decode('FmYLGxfgqYgq4y5ELAhrGmrkF1ucBiEahV3RkK8hAdtE'), decode(T22), decode(TENEO)], ATA);
  assert.deepEqual(seller, { address: '4CyPyvB2x7TtMpRe6hQdKhSydih3BgKeA3hydgWzwnQd', bump: 252 }, "the wash seller's TENEO account");
  assert.equal(isOnCurve('FmYLGxfgqYgq4y5ELAhrGmrkF1ucBiEahV3RkK8hAdtE'), true, 'the wash seller is a wallet');
  assert.equal(isOnCurve('7RWsYMGumYm9UCSV3VpBLqZf98usFRsMBGdnbTAMFDT'), false, 'the pool is not');
});

// ---------------------------------------------------------------- reading the trader's buy

test("R3 reading a buy: what the trader got and held, who else sold, and the pool's SOL", () => {
  const trader = wallet();
  const mint = wallet();
  const seller = wallet();
  const p = pool();
  const r = readTraderBuy(buyTx({ trader, mint, got: 1000n, pre: 5000n, sellers: [{ address: seller, had: 900n, sold: 300n }], poolOwner: p, poolGave: 700n, poolSol: 42.5 }), trader, mint);
  assert.equal(r.traderGot, 1000n);
  assert.equal(r.traderPre, 5000n);
  assert.equal(r.counterSold, 300n);
  assert.deepEqual(r.counterSellers, [{ address: seller, sold: 300n, signed: false }]);
  assert.equal(r.pool.owner, p);
  assert.equal(r.pool.gave, 700n);
  assert.equal(r.pool.sol, 42.5);
  assert.deepEqual(r.signers, [trader]);
});

test('R4 reading a buy: nothing to read when the trader got none of the coin, or the transaction failed', () => {
  const trader = wallet();
  const mint = wallet();
  assert.equal(readTraderBuy(buyTx({ trader, mint, got: 0n, pre: 10n }), trader, mint), null);
  const failed = buyTx({ trader, mint, got: 10n });
  failed.meta.err = { InstructionError: [0, 'Custom'] };
  assert.equal(readTraderBuy(failed, trader, mint), null);
  assert.equal(readTraderBuy(null, trader, mint), null);
  assert.equal(readTraderBuy({ meta: { preTokenBalances: 'junk', postTokenBalances: [{ owner: 1 }] } }, trader, mint), null, 'damaged data: null, never a crash');
});

test("R5 the real 18 Dec rug buys: another wallet that signed the trader's own transaction sold it the coins", () => {
  for (const id of REAL.rugs) {
    const r = row(id);
    const read = readTraderBuy(r.tx, r.traderAddress, r.mint);
    assert.ok(read.counterSold >= read.traderGot, `${r.symbol}: the other wallet sold at least what the trader "bought"`);
    assert.equal(read.counterSellers.length, 1);
    assert.equal(read.counterSellers[0].signed, true, 'and signed the same transaction');
    assert.ok(read.traderPre > 20n * read.traderGot, `${r.symbol}: the trader already held over 20x this buy`);
    const v = judgeTraderBuy(read, { buySol: 0.5 });
    assert.equal(v.verdict, 'blocked');
    assert.equal(v.kind, 'wash');
    assert.match(v.reason, /wash trade: in the same transaction another wallet \(\w{4}…\w{4}\) sold 10[0-9]% of what the trader "bought"/);
  }
});

test('R6 every one of the 152 real copied buys can be read (so the rug checks never refuse a real buy as unreadable)', () => {
  let unreadable = 0;
  for (const r of REAL.rows) {
    const buys = detectSwaps(r.tx, r.traderAddress).filter((e) => e.side === 'buy' && e.mint === r.mint);
    assert.equal(buys.length, 1, `trade ${r.id}: the parser sees the buy`);
    if (!readTraderBuy(r.tx, r.traderAddress, r.mint)) unreadable++;
  }
  assert.equal(unreadable, 0);
});

// ---------------------------------------------------------------- the verdict, check by check

const read = (o) => ({ traderGot: 1000n, traderPre: 0n, counterSold: 0n, counterSellers: [], pool: null, signers: [], decimals: 6, ...o });

test('R7 wash check: more than 25% sold by other wallets in the same transaction is blocked; 25% or less passes; 0 turns it off', () => {
  const seller = { address: wallet(), sold: 260n, signed: true };
  assert.equal(judgeTraderBuy(read({ counterSold: 260n, counterSellers: [seller] }), { buySol: 0.1 }).verdict, 'blocked');
  const ok = judgeTraderBuy(read({ counterSold: 250n, counterSellers: [{ ...seller, sold: 250n }] }), { buySol: 0.1 });
  assert.equal(ok.verdict, 'passed');
  assert.equal(ok.checks.wash, '25% sold by 1 other wallet');
  assert.equal(judgeTraderBuy(read({ counterSold: 2000n, counterSellers: [seller] }), { buySol: 0.1, s: { ...RUG_DEFAULTS, washMaxPct: 0 } }).verdict, 'passed');
  assert.equal(judgeTraderBuy(read({}), { buySol: 0.1 }).checks.wash, 'none');
});

test('R8 top-up check: holding more than 10x this buy before it is blocked; 10x or a fresh buy passes; the share of supply only when set', () => {
  const v = judgeTraderBuy(read({ traderPre: 10_100n }), { buySol: 0.1 });
  assert.equal(v.verdict, 'blocked');
  assert.equal(v.kind, 'bag');
  assert.match(v.reason, /already held 10\.1× more of this coin than it is buying now/);
  assert.equal(judgeTraderBuy(read({ traderPre: 10_000n }), { buySol: 0.1 }).verdict, 'passed');
  assert.equal(judgeTraderBuy(read({ traderPre: 0n }), { buySol: 0.1 }).checks.bag, 'none');
  // Share of all tokens: off by default, even for a big bag; on, 2% of supply is blocked over 1%.
  const big = read({ traderPre: 2000n });
  assert.equal(judgeTraderBuy(big, { buySol: 0.1, supply: 100_000n }).verdict, 'passed');
  const on = judgeTraderBuy(big, { buySol: 0.1, supply: 100_000n, s: { ...RUG_DEFAULTS, bagMaxSupplyPct: 1 } });
  assert.equal(on.verdict, 'blocked');
  assert.match(on.reason, /held 2\.00% of all tokens/);
  assert.equal(judgeTraderBuy(big, { buySol: 0.1, supply: null, s: { ...RUG_DEFAULTS, bagMaxSupplyPct: 1 } }).verdict, 'passed', 'unknown supply: not judged on it');
});

test('R9 pool checks: off by default; when set, a thin pool or a too-big share of it is blocked; an unseen pool is not judged', () => {
  const thin = read({ pool: { owner: pool(), gave: 1000n, sol: 8 } });
  assert.equal(judgeTraderBuy(thin, { buySol: 1 }).verdict, 'passed');
  assert.equal(judgeTraderBuy(thin, { buySol: 1 }).checks.pool, '8.0 SOL');
  const min = judgeTraderBuy(thin, { buySol: 1, s: { ...RUG_DEFAULTS, minPoolSol: 20 } });
  assert.equal(min.kind, 'pool');
  assert.match(min.reason, /thin pool: it holds only 8\.0 SOL \(your minimum is 20\)/);
  const share = judgeTraderBuy(thin, { buySol: 1, s: { ...RUG_DEFAULTS, maxPoolSharePct: 5 } });
  assert.match(share.reason, /our 1 SOL would be 12\.5% of its 8\.0 SOL/);
  assert.equal(judgeTraderBuy(read({}), { buySol: 1, s: { ...RUG_DEFAULTS, minPoolSol: 20 } }).verdict, 'passed');
});

test('R10 an unreadable buy NEEDS REVIEW (the copy is refused, like the scam filter)', () => {
  const v = judgeTraderBuy(null, { buySol: 0.1 });
  assert.equal(v.verdict, 'review');
  assert.deepEqual(v.checks, { trade: 'unreadable' });
});

test('R11 per-trader limits: the 4th open coin or more than 1.5 SOL from one trader is refused; other traders and 0 (off) are not', () => {
  const A = wallet();
  const B = wallet();
  const open = [{ source: A, costSol: 0.5 }, { source: A, costSol: 0.5 }, { source: B, costSol: 0.5 }];
  assert.equal(exposureBlock(open, A, 0.5), null, '2 coins / 1.0 SOL + 0.5 = 1.5: allowed');
  assert.match(exposureBlock([...open, { source: A, costSol: 0.1 }], A, 0.1), /already 3 open coins from this trader \(your maximum is 3\)/);
  assert.match(exposureBlock(open, A, 0.6), /1\.00 SOL already open in this trader's coins; 0\.6 more would pass your maximum of 1\.5 SOL/);
  assert.equal(exposureBlock(open, B, 0.5), null);
  assert.equal(exposureBlock([...open, { source: A, costSol: 5 }], A, 5, { ...RUG_DEFAULTS, traderMaxOpen: 0, traderMaxSol: 0 }), null);
  assert.equal(exposureBlock(null, A, 0.5), null);
});

test('R12 crash exit: a fall of 40% or more since the last price check sells; a slow slide does not; before any check it counts from the cost', () => {
  const pos = { costSol: 1 };
  assert.equal(crashed(pos, 0.55, 0.9), null, '-39% since the last check');
  const c = crashed(pos, 0.54, 0.9);
  assert.ok(c);
  assert.equal(Math.round(c.fromPrev * 100), -40);
  assert.equal(Math.round(c.fromCost * 100), -46);
  assert.equal(c.why, 'fell 40% since the last price check');
  assert.ok(crashed(pos, 0.03, null), 'no check yet: from the cost (the 17 Dec sleep: -97%)');
  assert.equal(crashed(pos, 0.5, 0.6), null, 'a slow slide is the stop-loss\'s job');
  assert.ok(crashed(pos, 1.2, 2.5), 'falling from a high counts too (+150% to +20%)');
  assert.equal(crashed(pos, 0.01, 1, { ...RUG_DEFAULTS, crashExitPct: 0 }), null, '0 turns it off');
  assert.equal(crashed({ costSol: 0 }, 0.1, 1), null);
  assert.equal(crashed(pos, NaN, 1), null);
});

test('R13 a rug-size loss: closed at -60% or worse', () => {
  assert.equal(isRugLoss(-0.3, 0.5), true);
  assert.equal(isRugLoss(-0.29, 0.5), false);
  assert.equal(isRugLoss(-0.4827, 0.5), true, 'TENEO');
  assert.equal(isRugLoss(-1, 0.5, { ...RUG_DEFAULTS, rugPauseLossPct: 0 }), false);
  assert.equal(isRugLoss(-1, 0), false);
});

test('R14 RugCheck: only "danger" risks of a known kind block; warnings, an empty or a failed answer pass', () => {
  assert.deepEqual(judgeRugCheck(null), { verdict: 'passed', checks: { rugcheck: 'unavailable' } });
  assert.equal(judgeRugCheck({ error: 'not found' }).verdict, 'passed');
  const danger = judgeRugCheck({ score_normalised: 80, risks: [{ name: 'Large Amount of LP Unlocked', level: 'danger' }, { name: 'Low Liquidity', level: 'warn' }] });
  assert.equal(danger.verdict, 'blocked');
  assert.equal(danger.kind, 'rugcheck');
  assert.equal(danger.reason, 'RugCheck: Large Amount of LP Unlocked');
  assert.equal(judgeRugCheck({ score_normalised: 60, risks: [{ name: 'Top 10 holders high ownership', level: 'warn' }] }).verdict, 'passed', 'a warning never blocks');
  assert.equal(judgeRugCheck({ score_normalised: 30, risks: [{ name: 'Something new', level: 'danger' }] }).verdict, 'passed', 'an unknown risk is shown, not blocking');
  // What RugCheck said about TENEO on 18 Dec (after the dump): nothing that blocks. The on-chain checks did the work.
  const teneo = judgeRugCheck({ score_normalised: 14, risks: [{ name: 'Low amount of LP Providers', level: 'warn' }] });
  assert.equal(teneo.verdict, 'passed');
  assert.equal(teneo.checks.rugcheck, 'score 14, Low amount of LP Providers');
});

test('R15 the defaults are the ones the replay was run with, and every one has a setting', async () => {
  // v4.9.5 adds firstEntryWinCap (the first-entry rule's win cap) and rebuyMaxRisePct (the "already up"
  // rule, replayed in RP9-RP11); the v4.9.0 replay variants run with the latter off.
  assert.deepEqual({ ...RUG_DEFAULTS }, { rugGuard: 1, washMaxPct: 25, bagMaxX: 10, bagMaxSupplyPct: 0, minPoolSol: 0, maxPoolSharePct: 0, traderMaxOpen: 3, traderMaxSol: 1.5, crashExitPct: 40, rugPauseLossPct: 60, rugSellOthers: 1, rugcheck: 1, keepAwake: 1, firstEntryWinCap: 2, rebuyMaxRisePct: 50 });
  const { SETTINGS, loadConfig } = await import('../src/config.js');
  const keys = Object.values(SETTINGS).filter((x) => x.group === 'rug').map((x) => x.key);
  assert.deepEqual(keys.sort(), Object.keys(RUG_DEFAULTS).sort());
  const c = loadConfig({ env: { RUG_BAG_MAX_X: '30', RUG_TRADER_MAX_OPEN: '0' }, envFile: null });
  assert.equal(c.defaults.bagMaxX, 30);
  assert.equal(c.defaults.traderMaxOpen, 0);
  assert.equal(c.defaults.washMaxPct, 25);
});
