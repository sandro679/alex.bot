// R1.3: the global live lock. Until R4 every live buy, every live sale, switching to live mode and every
// real liveSwap are refused. The lock is a constant in the code; nothing can change it. Practice is
// unchanged. Live positions are watched: each refused sale is recorded (no duplicates) and alerted
// (with a limit), saying that no sale was attempted. The bot never leaves practice here; nothing is
// signed or sent (the tripwire is active).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CopyTrader, buildPosition, liveSaleAmount } from '../src/trader.js';
import { detectSwaps } from '../src/parse.js';
import { ROOT } from '../src/config.js';
import * as W from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog, addressOnlyWallet, liveStandIn } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 40, takeProfitPct: 0, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, ladderPct: 0, safetyChecks: 0 };
const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const NO_SALE = 'The bot will not sell live positions while the safety lock is active. No sale was attempted.';

function bot({ standIn = true, defaults = {} } = {}) {
  const store = tmpStore();
  const rpc = new FakeRpc();
  const kp = addressOnlyWallet();
  const A = randomAddress();
  const M = randomAddress();
  const jupiter = new FakeJupiter({ [M]: 100 });
  const alerts = [];
  const trader = new CopyTrader({ store, rpc, jupiter, keypair: kp, notify: async (text, extra) => alerts.push({ text, extra }), log: quietLog, defaults: { ...DEFAULTS, ...defaults } });
  const swaps = standIn ? liveStandIn(trader) : [];
  return { store, rpc, kp, A, M, jupiter, alerts, trader, swaps };
}
const livePos = (M, A, extra = {}) => ({ mint: M, symbol: 'LIVE', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: A, openedAt: 1_700_000_000_000, buyTx: 'prepared', boughtSol: 0.1, ...extra });
const buyTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - RENT, 51 * SOL, RENT], postTok: [tb(2, mint, trader, 1_000_000)] });
const sellTx = (trader, mint) => makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10.5 * SOL - 5000, 49.5 * SOL, RENT], preTok: [tb(2, mint, trader, 1000)], postTok: [] });

/** The body of a method in a source file (up to the next method at the same indent). */
function body(src, signature) {
  const i = src.indexOf(signature);
  assert.ok(i >= 0, `not found: ${signature}`);
  const rest = src.slice(i + signature.length);
  const end = rest.search(/\n  (?:async )?[a-zA-Z]+\([^)]*\) \{\n|\n\}\n/);
  return rest.slice(0, end);
}
const firstStatement = (b) => b.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('//'));
/**
 * The body of a method found by its name (e.g. "async sellPosition("), whatever its parameters are:
 * exactly one definition must exist, and its line must open the body.
 */
function bodyByName(src, start) {
  const defs = src.split('\n').filter((l) => l.startsWith(`  ${start}`));
  assert.equal(defs.length, 1, `exactly one definition of ${start}`);
  assert.ok(defs[0].trimEnd().endsWith('{'), `${start}: the definition line opens the body`);
  return body(src, defs[0]);
}

// ---------------------------------------------------------------- LK3: the guards, by reading the code

test('LK3: the live lock is a constant, and each guard is the first statement of its function', () => {
  const wi = read('src/wallet-identity.js');
  assert.match(wi, /^export const LIVE_LOCK = true;$/m);
  assert.equal((wi.match(/LIVE_LOCK\s*=(?!=)/g) ?? []).length, 1, 'assigned once');
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js'))) {
    const s = read(`src/${f}`);
    if (f !== 'wallet-identity.js') assert.doesNotMatch(s, /LIVE_LOCK\s*=(?!=)|liveLocked\s*=(?!=)/, `${f} assigns the lock`);
    assert.doesNotMatch(s, /process\.env[^\n]*(LIVE_LOCK|SAFETY_LOCK)|(LIVE_LOCK|liveLocked)[^\n]*(settings\(\)|overrides|process\.env)/, `${f}: the lock never depends on settings or the environment`);
  }
  const t = read('src/trader.js');
  assert.equal(firstStatement(body(t, 'async copyBuy(owner, ev, signature, receivedAt) {')), "if (liveLocked(this.mode)) return this.refuseLive('buy', ev.mint); // R1.3 live lock");
  assert.equal(firstStatement(body(t, 'async doBuy(mode, owner, ev, signature, receivedAt, s) {')), "if (liveLocked(mode)) return this.refuseLive('buy', ev.mint); // R1.3 live lock: before any side effect");
  // Found by name, so new options don't hide it (30 Nov: `expect` was added); the assertion is unchanged.
  assert.match(firstStatement(bodyByName(t, 'async sellPosition(')), /^if \(liveLocked\(mode\)\) return this\.blockLiveSale\(/);
  assert.equal(firstStatement(body(t, 'async doSell(mode, pos, fraction, reason, traderSig, auto = false, quietFail = false) {')), 'if (liveLocked(mode)) {');
  assert.match(firstStatement(body(t, "async liveSwap(inputMint, outputMint, amount, { attempts = 1, since = null, maxAgeMs = Infinity, firstOrder = null } = {}) {")), /^if \(LIVE_LOCK\) throw /);
  assert.match(firstStatement(body(t, 'setMode(mode) {')), /^const refused = liveSwitchRefusal\(mode\);/);
  // Everything that orders, signs, sends or deletes comes after the guard.
  const ls = body(t, "async liveSwap(inputMint, outputMint, amount, { attempts = 1, since = null, maxAgeMs = Infinity, firstOrder = null } = {}) {");
  const g = ls.indexOf('if (LIVE_LOCK)');
  for (const x of ['this.jupiter.order(', 'signTransaction(', 'this.jupiter.execute(']) assert.ok(ls.indexOf(x) > g, `${x} after the guard`);
  const ds = body(t, 'async doSell(mode, pos, fraction, reason, traderSig, auto = false, quietFail = false) {');
  const dg = ds.indexOf('if (liveLocked(mode))');
  assert.equal(ds.match(/delete this\.book\(mode\)\[pos\.mint\]/g).length, 2, 'the two places that remove a position');
  for (const x of ['getTokenBalance(', 'delete this.book(mode)[pos.mint]', 'this.liveSwap(']) assert.ok(ds.indexOf(x) > dg, `${x} after the guard`);
  const db = body(t, 'async doBuy(mode, owner, ev, signature, receivedAt, s) {');
  assert.ok(db.indexOf('getTokenInfo(') > db.indexOf('if (liveLocked(mode))'));
  // No other place deletes a position or calls the swap or signing code.
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js') && x !== 'trader.js')) {
    const s = read(`src/${f}`);
    assert.doesNotMatch(s, /\.liveSwap\(|\.doSell\(|\.doBuy\(|delete [a-zA-Z.]*book\(/, `${f}`);
    if (f !== 'wallet.js') assert.doesNotMatch(s, /signTransaction\(/, `${f} signs`);
  }
});

// ---------------------------------------------------------------- BG1–BG4: the doBuy guard

test('BG1: doBuy("live") with stand-ins for the RPC, Jupiter and liveSwap: 0 calls, 0 positions, spending and in-flight unchanged', async () => {
  const { trader, rpc, jupiter, swaps, A, M } = bot();
  let rpcCalls = 0;
  for (const name of ['getTokenInfo', 'getMintInfo', 'getTokenBalance']) {
    const real = rpc[name]?.bind(rpc);
    rpc[name] = (...x) => (rpcCalls++, real?.(...x));
  }
  const ev = detectSwaps(buyTx(A, M), A).find((e) => e.side === 'buy');
  const spent = JSON.stringify(trader.daily().spent);
  const r = await trader.doBuy('live', A, ev, 'sig', Date.now(), trader.settings());
  assert.equal(r, null);
  assert.equal(rpcCalls, 0);
  assert.equal(jupiter.orders.length, 0);
  assert.equal(swaps.length, 0);
  assert.deepEqual(trader.book('live'), {});
  assert.equal(JSON.stringify(trader.daily().spent), spent);
  assert.equal(trader.inFlight.size, 0);
});

test('BG2: the same with no stand-ins at all: nothing reaches the tripwire', async () => {
  const { trader, A, M, jupiter } = bot({ standIn: false });
  const hits = T.hits.length;
  const ev = detectSwaps(buyTx(A, M), A).find((e) => e.side === 'buy');
  await trader.doBuy('live', A, ev, 'sig', Date.now(), trader.settings());
  await trader.copyBuyAs('live', A, ev, 'sig2', Date.now());
  trader.book('live')[M] = livePos(M, A);
  await trader.sellPosition('live', M, 1, 'test');
  await trader.doSell('live', trader.book('live')[M], 1, 'test', null);
  assert.equal(T.hits.length, hits, 'no tripwire hit: every live route stopped at its guard');
  assert.equal(jupiter.orders.length, 0);
  assert.ok(trader.book('live')[M], 'the position is kept');
});

test('BG4: a practice buy behaves exactly as before (the guard is live only)', async () => {
  const { trader, A, M, jupiter } = bot();
  await trader.addWallet(A, 'a');
  await trader.processTx(buyTx(A, M), 'b', [A], Date.now());
  const p = trader.book('practice')[M];
  assert.ok(p);
  assert.equal(p.buyWallet, undefined, 'practice positions carry no buyWallet');
  assert.ok(jupiter.orders.length > 0);
});

// ---------------------------------------------------------------- PF1, PF2: the pure functions

test('PF1: liveSaleAmount reproduces the old live amount rules (whole, partial, lower balance, unreadable balance, > 2^53)', () => {
  const big = 2n ** 60n + 7n;
  assert.equal(liveSaleAmount({ fraction: 1, posAmount: 1_000_000n, onChain: 999_000n }), 999_000n, 'a full sale sells what the wallet holds');
  assert.equal(liveSaleAmount({ fraction: 1, posAmount: 1_000_000n, onChain: null }), 1_000_000n, 'or the recorded amount if unreadable');
  assert.equal(liveSaleAmount({ fraction: 0.5, posAmount: 1_000_000n, onChain: 1_000_000n }), 500_000n);
  assert.equal(liveSaleAmount({ fraction: 0.5, posAmount: 1_000_000n, onChain: 300_000n }), 300_000n, 'capped by the balance');
  assert.equal(liveSaleAmount({ fraction: 0.3, posAmount: 500_000n, onChain: null }), 150_000n);
  assert.equal(liveSaleAmount({ fraction: 1, posAmount: big, onChain: big }), big);
  assert.equal(liveSaleAmount({ fraction: 0.5, posAmount: big, onChain: big }), big / 2n);
});

test('PF2: buildPosition gives the same record as before for practice, and adds buyWallet for live', () => {
  const A = randomAddress();
  const M = randomAddress();
  const ev = detectSwaps(buyTx(A, M), A).find((e) => e.side === 'buy');
  const args = { ev, result: { signature: null, inAmount: 100_000_000n, outAmount: 123n }, info: { symbol: 'X', name: 'Ex' }, owner: A, signature: 's', now: 42, gap: 0.1234, traderPrice: 5 };
  const practice = buildPosition({ mode: 'practice', ...args });
  assert.deepEqual(practice, { mint: M, symbol: 'X', name: 'Ex', decimals: ev.decimals, amount: '123', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: A, openedAt: 42, buyTx: null, traderTx: 's', entryGapPct: 12.3, boughtSol: 0.1, trader: { buyPrice: 5, buyAmount: ev.amount.toString(), soldAmount: '0', soldSol: 0, out: false } });
  const W1 = randomAddress();
  const live = buildPosition({ mode: 'live', ...args, wallet: W1 });
  assert.deepEqual(live, { ...practice, buyWallet: W1 });
});

// ---------------------------------------------------------------- AL1, AL2: blocked exits and alerts

test('AL1: a blocked exit alert says no sale was attempted; one per kind per coin per 24 h; one per new trader sale; with a mute button', async () => {
  const { trader, alerts, swaps, A, M, jupiter, rpc } = bot({ defaults: { stopLossPct: 40 } });
  let now = 1_800_000_000_000;
  trader.now = () => now;
  await trader.addWallet(A, 'a');
  trader.book('live')[M] = livePos(M, A, { openedAt: now - 600_000 });
  jupiter.prices[M] = 50; // −50%: the stop-loss condition holds
  for (let i = 0; i < 10; i++) await trader.checkExits();
  assert.equal(alerts.length, 1, 'one alert for 10 checks');
  assert.match(alerts[0].text, /^⚠️ \$LIVE[^:]*\(live\): stop-loss hit \([^)]*%\)\. /);
  assert.ok(alerts[0].text.endsWith(NO_SALE));
  assert.match(alerts[0].extra.replyMarkup.inline_keyboard[0][0].callback_data, /^lm!:/);
  now += 23 * 3_600_000;
  await trader.checkExits();
  assert.equal(alerts.length, 1, 'still within 24 h');
  now += 2 * 3_600_000;
  await trader.checkExits();
  assert.equal(alerts.length, 2, 'again after 24 h');
  const [rec] = trader.state.walletRecovery.blockedExits;
  assert.equal(rec.kind, 'stop-loss');
  assert.equal(rec.count, 12, 'one record, counted');
  // Two different trader sales: one alert each; the same sale again: no new record, no new alert.
  rpc.tokenBalances.set(`${A}:${M}`, 1000n);
  await trader.processTx(sellTx(A, M), 't1', [A], now);
  await trader.processTx(sellTx(A, M), 't2', [A], now);
  trader.seen.clear();
  await trader.processTx(sellTx(A, M), 't1', [A], now);
  const copied = trader.state.walletRecovery.blockedExits.filter((b) => b.kind === 'copied');
  assert.deepEqual(copied.map((b) => [b.event, b.count]), [['t1', 2], ['t2', 1]]);
  assert.equal(alerts.length, 4);
  assert.equal(swaps.length, 0);
  assert.equal(trader.book('live')[M].amount, '1000000');
});

test('AL1: limits: at most 20 copied-sale records per coin and 500 in all; beyond that, counters only', () => {
  const data = {};
  for (let i = 0; i < 25; i++) W.recordBlockedExit(data, { mint: 'M', kind: 'copied', traderSig: `s${i}`, reason: 'r' }, i);
  assert.equal(data.walletRecovery.blockedExits.length, 20);
  assert.equal(data.walletRecovery.overflow['copied|M'], 5);
  for (let i = 0; i < 600; i++) W.recordBlockedExit(data, { mint: `N${i}`, kind: 'stop-loss', reason: 'r' }, i);
  assert.equal(data.walletRecovery.blockedExits.length, 500);
});

test('AL2: a muted position records blocked exits without alerts; manual attempts are recorded, never alerted', async () => {
  const { trader, alerts, A, M, jupiter } = bot({ defaults: { stopLossPct: 40 } });
  await trader.addWallet(A, 'a');
  const pos = livePos(M, A);
  trader.book('live')[M] = pos;
  const id = W.alertButton(trader.state, pos, 'mute', trader.now());
  assert.equal(W.useAlertButton(trader.state, id, pos, trader.now()).ok, true);
  jupiter.prices[M] = 50;
  await trader.checkExits();
  await trader.sellPosition('live', M, 1, 'you asked', { kind: 'manual', source: 'telegram' });
  assert.equal(alerts.length, 0);
  assert.deepEqual(trader.state.walletRecovery.blockedExits.map((b) => b.kind).sort(), ['manual', 'stop-loss']);
});

test('AL3: mute/unmute buttons work once, only for the exact position (stale, reused and reopened-coin buttons are refused)', () => {
  const data = {};
  const pos = { mint: 'M', openedAt: 1, buyTx: 'b1' };
  const id = W.alertButton(data, pos, 'mute', 10);
  assert.equal(W.useAlertButton(data, id, { ...pos, openedAt: 2 }, 11).ok, false, 'the coin was bought again: refused');
  assert.equal(W.useAlertButton(data, id, null, 11).ok, false, 'closed: refused');
  assert.equal(W.useAlertButton(data, id, pos, 11).ok, true);
  assert.equal(W.useAlertButton(data, id, pos, 12).ok, false, 'used once');
  assert.equal(W.alertsMuted(data, pos), true);
  assert.equal(W.alertsMuted(data, { ...pos, openedAt: 2 }), false, 'a reopened position is not muted');
  const old = W.alertButton(data, pos, 'unmute', 0);
  assert.equal(W.useAlertButton(data, old, pos, 8 * 24 * 3_600_000).ok, false, 'expired');
  const un = W.alertButton(data, pos, 'unmute', 20);
  assert.equal(W.useAlertButton(data, un, pos, 21).ok, true);
  assert.equal(W.alertsMuted(data, pos), false);
});

test('LK4 (unit): setMode("live") is refused by liveSwitchRefusal before anything changes; practice still switches', () => {
  assert.equal(W.liveSwitchRefusal('live'), 'Live mode stays off while the safety lock is active. Nothing was changed.');
  assert.equal(W.liveSwitchRefusal('practice'), null);
  assert.equal(W.liveLocked('live'), true);
  assert.equal(W.liveLocked('practice'), false);
});

test('NT2: no message added by R1.3 points to selling (or any transaction) in another wallet app', () => {
  const texts = [W.SALE_REFUSAL, W.SWITCH_REFUSAL, W.BUY_REFUSAL, W.LOCK_BANNER, W.blockedExitAlert('$X', 'stop-loss hit')];
  for (const t of texts) assert.doesNotMatch(t, /phantom|solscan|sell it yourself|yourself/i, t);
  assert.equal(W.SALE_REFUSAL, 'The bot will not sell live positions while the safety lock is active. No sale was attempted.');
  assert.equal(W.LOCK_BANNER, 'Live trading is locked by the safety lock: live positions are watched, not bought or sold.');
  // The R1.3 module itself contains no such wording.
  assert.doesNotMatch(read('src/wallet-identity.js'), /phantom|solscan|sell it yourself/i);
});
