// 20-minute grand test: the whole app (bot + Telegram + dashboard) against a chaotic fake Solana, with a real
// headless browser clicking the screen and a fake Telegram user poking commands and buttons. Phases: defaults →
// all v4.6 trading features on → restart (from a prepared saved live mode with live positions: must start in practice) → live positions watched while the safety lock refuses every live sale (R1.3), the bot staying in practice → feed outages → two-copies conflict →
// back to practice → panic sell. Rules ("invariants") are checked every second; everything odd is written down.
import fs from 'node:fs';
import { tripView as vsTripView, vsSummary } from '../../src/vs.js';
const tripCounts = {};
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApp } from '../../src/app.js';
import { ROOT } from '../../src/config.js';
import * as b58 from '../../src/base58.js';
import { makeTx, tb, randomAddress, tmpDir, quietLog, waitFor, buildUnsignedTx } from '../helpers.js';
import { createFakeWorld, USDC_MINT, SOL_MINT } from '../fakeworld.js';
import { CHAT_MAX } from '../../src/ui/chat-log.js';

// R1: refuses to run without the no-live tripwire: node test/run.mjs --script test/long/grand47.mjs MINUTES
if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs --script test/long/grand47.mjs');
  process.exit(2);
}

const MINUTES = Number(process.argv[2] ?? 20);
// Mandatory (tools/security/README.md): this test runs only under the network guard.
const GUARD_LOG = process.env.GUARD_LOG;
if (!/no-network-guard\.mjs/.test(process.env.NODE_OPTIONS ?? '') || !GUARD_LOG) {
  console.error('Refusing to run: start this test under the network guard, with GUARD_LOG set (see test/long/README.md).');
  process.exit(2);
}
// Results go outside the project folder (a fresh temp folder unless GRAND_OUT says otherwise).
const REPO = path.resolve(fileURLToPath(new URL('../..', import.meta.url))); // (works on Windows too)
const OUT = path.resolve(process.env.GRAND_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), 'alex-bot-long-')));
if (OUT === REPO || OUT.startsWith(REPO + path.sep)) {
  console.error(`Refusing to run: results folder ${OUT} is inside the project folder.`);
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });
console.log(`results folder: ${OUT}`);
const T0 = Date.now();
const at = (min) => T0 + min * 60_000 * (MINUTES / 20); // phase times scale with the run length
const elapsed = () => ((Date.now() - T0) / 60_000).toFixed(1);
const logf = fs.createWriteStream(path.join(OUT, 'grand.log'));
const log = (...a) => {
  const line = `[${elapsed()}m] ${a.join(' ')}`;
  logf.write(line + '\n');
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ---- DIAGNOSTICS (harness only): every bot log line, with a snapshot of the bot's state
let diagHook = null;
const diagLines = [];
const diagLog = {
  info: (...a) => { const text = a.map(String).join(' '); diagLines.push({ t: Date.now(), level: 'info', text }); diagHook?.('info', text); },
  warn: (...a) => { const text = a.map(String).join(' '); diagLines.push({ t: Date.now(), level: 'warn', text }); diagHook?.('warn', text); },
  error: (...a) => { const text = a.map(String).join(' '); diagLines.push({ t: Date.now(), level: 'error', text }); diagHook?.('error', text); },
};
const SOL = 1e9;
const RENT = 2_039_280;
const USD_PER_SOL = 200;

const violations = [];
const seenViolation = new Set();
const violate = (kind, detail) => {
  const key = `${kind}:${detail}`.slice(0, 160);
  if (seenViolation.has(key)) return;
  seenViolation.add(key);
  violations.push({ t: elapsed(), kind, detail });
  log('VIOLATION', kind, detail);
};
process.on('unhandledRejection', (e) => violate('unhandledRejection', String(e?.stack || e).slice(0, 300)));
process.on('uncaughtException', (e) => {
  // An exception that escapes the test script ends the run as a failure (it used to hang).
  violate('uncaughtException', String(e?.stack || e).slice(0, 300));
  setTimeout(() => process.exit(1), 500);
});

// ------------------------------------------------------------------ the fake world, with chaos
const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const world = await createFakeWorld({ token: TOKEN });
const price = new Map(); // mint -> lamports per raw unit
const priceOf = (m) => {
  if (!price.has(m)) price.set(m, 60 + Math.random() * 140);
  return price.get(m);
};
const pending = new Map(); // live orders: requestId -> { taker, inputMint, outputMint, inAmount, outAmount }
let reqN = 0;
const stats = { orders: 0, executes: 0, badSignatures: 0, execFail: 0, droppedAfterLanding: 0, rpc429: 0, jup429: 0, netErrors: 0 };
const sigsByWallet = new Map(); // trader -> [{ signature, blockTime, err }]
const bal = (k) => BigInt(world.balances.get(k) ?? '0');
const setBal = (k, v) => (v > 0n ? world.balances.set(k, v.toString()) : world.balances.delete(k));
let botAddress = null;

let chaosOn = false; // switched on once setup is done
let hold = false; // true during the deterministic checks: random traffic, users and network errors pause
// true while a phase relies on the bot's pause or emergency-stop state: only the simulated user (Telegram
// and dashboard clicks) waits; trader traffic and network chaos keep running. A random /pause, /resume or
// Pause/Resume tap could otherwise undo the phase's own setting.
let userHold = false;
const frozen = new Set(); // coins of the deterministic checks: their price doesn't move
const gapWindows = []; // deliberate outages: { kind, from, to }
const checks = []; // results of the deterministic checks
const FAULT = process.env.GRAND_FAULT ?? ''; // for proving the checks can fail (never set in normal runs)
if (FAULT) console.log(`!!! FAULT INJECTION: ${FAULT}`);
const realFetch = globalThis.fetch;
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.host === world.base && u.pathname === '/jup/order') {
    await sleep(Math.random() * 150);
    if (chaosOn && !hold && Math.random() < 0.04) return stats.jup429++, jsonRes({ error: 'Too many requests' }, 429);
    if (chaosOn && !hold && Math.random() < 0.015) throw (stats.netErrors++, new TypeError('fetch failed'));
    stats.orders++;
    const amount = BigInt(u.searchParams.get('amount'));
    const input = u.searchParams.get('inputMint');
    const output = u.searchParams.get('outputMint');
    const taker = u.searchParams.get('taker');
    let out;
    if (input === SOL_MINT && output === USDC_MINT) out = (amount * BigInt(USD_PER_SOL)) / 1000n;
    else if (input === SOL_MINT) out = BigInt(Math.max(1, Math.floor(Number(amount) / priceOf(output))));
    else out = BigInt(Math.floor(Number(amount) * priceOf(input)));
    const o = { inAmount: amount.toString(), outAmount: out.toString(), router: 'metis', transaction: null };
    if (taker) {
      o.transaction = buildUnsignedTx([taker]).base64;
      o.requestId = `req${++reqN}`;
      pending.set(o.requestId, { taker, inputMint: input, outputMint: output, inAmount: amount, outAmount: out });
    }
    return jsonRes(o);
  }
  if (u.host === world.base && u.pathname === '/jup/execute') {
    // R1: no test executes a trade. Reaching this is a tripwire hit and a violation.
    stats.executes++;
    globalThis[Symbol.for('alexbot.no-live-tripwire')].hit('long test: fake /jup/execute');
    violate('live', 'a trade execution was attempted');
    return jsonRes({ error: 'tests never execute trades' }, 403);
  }
  if (u.host === world.base && u.pathname === '/rpc') {
    if (chaosOn && !hold && Math.random() < 0.025) return stats.rpc429++, new Response('busy', { status: 429 });
    const body = JSON.parse(opts.body ?? '{}');
    if (body.method === 'getSignaturesForAddress') {
      const list = (sigsByWallet.get(body.params[0]) ?? []).slice(-(body.params[1]?.limit ?? 45)).reverse();
      return jsonRes({ jsonrpc: '2.0', id: body.id, result: list });
    }
  }
  return realFetch(url, opts);
};

// ------------------------------------------------------------------ the app, set up like a new user would
const root = tmpDir();
fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
const PORT = 3796;
// Step 1's hard daily limit (HARD_MAX_DAILY, default 10 SOL) caps the daily limit setting. A 20-minute run
// spends more than 10 SOL, so the test sets it explicitly (equal to its daily limit) and every expectation
// below uses the effective limit: the smaller of the two.
const HARD_DAILY_SOL = 60;
const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL, MAX_OPEN_POSITIONS: '8', DAILY_LIMIT_SOL: '60', DAILY_SUMMARY_HOUR: '-1', HARD_MAX_DAILY: String(HARD_DAILY_SOL) };
const startApp = () => createApp({ rootDir: root, port: PORT, env, log: diagLog, rpcUrlForKey: () => world.env.RPC_URL, onQuit: () => {} });
let app = await startApp();
const call = async (p, body) => {
  const r = await realFetch(`http://localhost:${PORT}${p}`, { method: body ? 'POST' : 'GET', headers: { 'X-Alex-Bot': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};
await call('/api/setup/telegram', { token: TOKEN });
world.say('hi', 4242, { first_name: 'Leqso' });
await waitFor(async () => (await call('/api/state')).setup.candidate, { what: 'candidate' });
await call('/api/setup/owner', { id: '4242' });
await call('/api/setup/helius', { key: 'good-helius-key-123' });
await call('/api/setup/jupiter', { key: 'jup-key-1' });
await call('/api/setup/finish', {});
await waitFor(() => app.ctx.bot, { what: 'bot started' });
botAddress = app.ctx.bot.keypair.address;
const trader = () => app.ctx.bot.trader;
if (trader().hardLimits.maxDailySol !== HARD_DAILY_SOL) violate('setup', `hard daily limit is ${trader().hardLimits.maxDailySol}, expected ${HARD_DAILY_SOL} from HARD_MAX_DAILY`);
const dailyCap = (t, s) => Math.min(s.dailyLimitSol, t.hardLimits.maxDailySol);
log('app ready at', app.url, 'bot wallet', botAddress.slice(0, 6));

const traders = [];
for (let i = 0; i < 6; i++) {
  const a = randomAddress();
  const usdc = randomAddress();
  world.usdcAccounts.set(a, [usdc]);
  await call('/api/wallets/add', { address: a, name: `trader${i}` });
  traders.push({ a, u: usdc, holding: new Map(), dumper: i === 5 });
}
await sleep(1500);
chaosOn = true;

// ------------------------------------------------------------------ traders: buy, sell (some missed), fees, junk
let sigN = 0;
const counts = { buy: 0, sell: 0, partial: 0, missedSell: 0, fee: 0, junk: 0, pumpBeforeCopy: 0, scam: 0 };
const addSig = (tr, signature) => {
  const list = sigsByWallet.get(tr.a) ?? [];
  list.push({ signature, blockTime: Math.floor(Date.now() / 1000), err: null });
  if (list.length > 200) list.shift();
  sigsByWallet.set(tr.a, list);
};
const usdcRaw = (sol) => Math.round(sol * USD_PER_SOL * 1e6);
const diag = { buys: new Map(), notifyFail: 0, phaseOf: () => phase?.name ?? 'setup' };
let lastUserAction = null;
{ const say = world.say, tap = world.tap;
  world.say = (text, ...r) => { lastUserAction = `${elapsed()}m says ${text}`; return say(text, ...r); };
  world.tap = (data, ...r) => { lastUserAction = `${elapsed()}m taps ${data}`; return tap(data, ...r); }; }
const diagSnapshot = () => {
  const t = app?.ctx?.bot?.trader;
  if (!t) return { bot: 'not running' };
  const s = t.settings();
  const mode = t.mode;
  const pending = [...t.inFlight.keys()].filter((k) => k.startsWith(`${mode}:`)).length;
  return { mode, open: Object.keys(t.book(mode)).length, pending, maxpos: s.maxOpenPositions, paused: !!t.state.paused, blocked: t.blockedReason ?? null, spent: Math.round(t.daily().spent[mode] * 1000) / 1000, dailyLimit: Math.min(s.dailyLimitSol, t.hardLimits.maxDailySol), hardDaily: t.hardLimits.maxDailySol, dayPnl: Math.round(t.daily().pnl[mode] * 1000) / 1000, lossLimit: s.dailyLossLimitSol, feedOpen: app.ctx.bot.stream.isOpen() };
};
async function traderStep() {
  const tr = traders[Math.floor(Math.random() * traders.length)];
  const sig = `g${sigN++}`;
  const r = Math.random();
  let notify = true;
  if (r < 0.3) {
    const mint = randomAddress();
    if (Math.random() < 0.1) (world.mints.set(mint, { freezeAuthority: randomAddress() }), counts.scam++);
    const units = 1_000_000;
    const spentSol = (priceOf(mint) * units) / SOL;
    tr.holding.set(mint, units);
    world.balances.set(`${tr.a}:${mint}`, String(units));
    world.txs.set(sig, makeTx({ keys: [randomAddress(), tr.u, randomAddress()], pre: [3 * SOL, RENT, 0], post: [3 * SOL - 5000 - RENT, RENT, RENT], preTok: [tb(1, USDC_MINT, tr.a, 500_000_000)], postTok: [tb(1, USDC_MINT, tr.a, 500_000_000 - usdcRaw(spentSol)), tb(2, mint, tr.a, units)] }));
    counts.buy++;
    diag.buys.set(sig, { sig, mint, trader: tr.a, name: `trader${traders.indexOf(tr)}`, phase: diag.phaseOf(), genAt: Date.now(), notified: null, decoded: null, outcome: null, scam: world.mints.has(mint) });
    if (Math.random() < 0.1) (price.set(mint, priceOf(mint) * 1.35), counts.pumpBeforeCopy++); // ran up before we could copy
    if (tr.dumper) setTimeout(() => price.set(mint, priceOf(mint) * 0.4), 4000 + Math.random() * 4000);
  } else if (r < 0.5 && tr.holding.size) {
    const mints = [...tr.holding.keys()];
    const mint = mints[Math.floor(Math.random() * mints.length)];
    const held = tr.holding.get(mint);
    const partial = Math.random() < 0.25 && held > 400_000;
    const sold = partial ? Math.floor(held / 2) : held;
    const left = held - sold;
    const gotSol = (priceOf(mint) * sold) / SOL;
    world.txs.set(sig, makeTx({ keys: [randomAddress(), tr.u, randomAddress()], pre: [3 * SOL, RENT, RENT], post: [3 * SOL - 5000, RENT, RENT], preTok: [tb(1, USDC_MINT, tr.a, 100_000_000), tb(2, mint, tr.a, held)], postTok: [tb(1, USDC_MINT, tr.a, 100_000_000 + usdcRaw(gotSol)), tb(2, mint, tr.a, left)] }));
    if (left > 0) (tr.holding.set(mint, left), world.balances.set(`${tr.a}:${mint}`, String(left)), counts.partial++);
    else (tr.holding.delete(mint), world.balances.delete(`${tr.a}:${mint}`));
    counts.sell++;
    if (Math.random() < 0.05) (notify = false, counts.missedSell++); // the bot never hears about it: the missed-sell checker must catch it
  } else if (r < 0.88) {
    world.txs.set(sig, makeTx({ keys: [randomAddress(), tr.u], pre: [SOL, RENT], post: [SOL - 5000, RENT], preTok: [tb(1, USDC_MINT, tr.a, 5_000_000), tb(2, randomAddress(), 'Someone', 9)], postTok: [tb(1, USDC_MINT, tr.a, 5_522_500), tb(2, randomAddress(), 'Someone', 99)] }));
    counts.fee++;
  } else {
    world.txs.set(sig, { meta: { err: null, preTokenBalances: [{ owner: tr.a, mint: 5, uiTokenAmount: { amount: 'x' } }], postBalances: 'nope' }, transaction: { message: { accountKeys: 'junk' } } });
    counts.junk++;
  }
  addSig(tr, sig);
  if (notify) {
    try {
      if (FAULT === 'silent-drop' && diag.buys.has(sig) && !globalThis.__dropped && Date.now() - T0 > 20_000) {
        globalThis.__dropped = true; // the feed silently loses one buy outside any deliberate outage
        diag.buys.get(sig).notified = true;
        throw Object.assign(new Error('swallowed'), { swallowed: true });
      }
      world.notifyLogs(tr.u, sig);
      if (diag.buys.has(sig)) diag.buys.get(sig).notified = true;
    } catch (e) {
      if (e.swallowed) return;
      diag.notifyFail++;
      if (diag.buys.has(sig)) Object.assign(diag.buys.get(sig), { notified: false, notifyError: e.message });
    }
  }
}
// Prices move every second; sometimes a coin pumps or dumps hard.
const priceTimer = setInterval(() => {
  const keys = [...price.keys()].slice(-400);
  for (const m of keys) {
    if (frozen.has(m)) continue;
    let p = price.get(m) * Math.exp((Math.random() - 0.48) * 0.08);
    if (Math.random() < 0.004) p *= 1.8;
    if (Math.random() < 0.004) p *= 0.45;
    price.set(m, Math.min(5000, Math.max(5, p)));
  }
}, 1000);

// ------------------------------------------------------------------ phases
const phaseBuys = []; // [{ name, from, buysAtStart }]
const totalBuys = () => { const t = app.ctx.bot?.trader; return t ? t.state.stats.practice.buys + t.state.stats.live.buys : 0; };
const phase = { name: 'defaults', maxcoinOn: null, maxcoinOff: null, conflictOn: null, conflictOff: null, restartOk: null, panicOk: null };
const pauses = new Map(); // address -> [{ from, to }]
// R1: live positions come only from a prepared saved state (written while the bot is stopped); the bot
// stays in practice. Their exits go through a recording stand-in for this trader's liveSwap.
const liveFixture = []; // [{ mint, tr, expect }]
const liveSwaps = []; // what the stand-in was asked to do
let liveBuyAttempts = 0;
function installLiveStandIn(t) {
  t.liveSwap = async (inputMint, outputMint, amount) => {
    const rec = { at: Date.now(), inputMint, outputMint, amount: BigInt(amount), side: inputMint === SOL_MINT ? 'buy' : 'sell', phase: phase.name };
    liveSwaps.push(rec);
    if (rec.side === 'buy') {
      liveBuyAttempts++;
      violate('live', 'a live BUY was attempted while the bot is in practice');
      throw new Error('stand-in: live buys are not allowed');
    }
    await sleep(50 + Math.random() * 200);
    if (!hold && Math.random() < 0.03) throw Object.assign(new Error("the swap didn't go through (stand-in: failed to land)"), { retryable: true });
    const held = bal(`${botAddress}:${inputMint}`);
    if (rec.amount > held) violate('live', `asked to sell more ${inputMint.slice(0, 6)} than the bot holds`);
    setBal(`${botAddress}:${inputMint}`, held - rec.amount);
    const out = BigInt(Math.floor(Number(rec.amount) * priceOf(inputMint)));
    world.lamports += Number(out);
    return { signature: `standin_${liveSwaps.length}`, inAmount: rec.amount, outAmount: out };
  };
}
/** Adds prepared live positions to the saved state on disk (the bot is stopped; mode stays practice). */
function writeLiveFixture(stateFile) {
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (st.mode !== 'practice') violate('live', `saved mode was ${st.mode} before the fixture`);
  st.positions.live ??= {};
  const expects = ['stop-loss', 'copied sell', 'missed sell', 'kept'];
  for (let i = 0; i < 4; i++) {
    const tr = cleanTraders()[i];
    const mint = randomAddress();
    const units = 1_000_000;
    price.set(mint, 100);
    frozen.add(mint);
    // Only the "kept" coin joins the random traffic; the others are sold by their own deterministic step.
    if (i === 3) tr.holding.set(mint, units);
    world.balances.set(`${tr.a}:${mint}`, String(units));
    setBal(`${botAddress}:${mint}`, BigInt(units));
    st.positions.live[mint] = { mint, symbol: `LIVE${i}`, name: null, decimals: 6, amount: String(units), costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: tr.a, openedAt: Date.now() - 10 * 60_000, buyTx: `prepared_${i}`, traderTx: null, entryGapPct: 0, boughtSol: 0.1, trader: { buyPrice: 100 / SOL, buyAmount: String(units), soldAmount: '0', soldSol: 0, out: false } };
    liveFixture.push({ mint, tr, expect: expects[i] });
  }
  st.mode = 'live'; // R1.2: a saved live mode (prepared file only); every start must return to practice
  fs.writeFileSync(stateFile, JSON.stringify(st));
}

async function setSettings(values) {
  await call('/api/settings', { values });
  log('settings', JSON.stringify(values));
}

function startPhase(name) {
  const last = phaseBuys[phaseBuys.length - 1];
  if (last) last.buys = totalBuys() - last.buysAtStart;
  phaseBuys.push({ name, from: elapsed(), fromMs: Date.now(), buysAtStart: totalBuys(), snapAtStart: diagSnapshot() });
  phase.name = name;
}
// ---- DIAGNOSTICS: link bot log lines and saved records to each generated buy
const byMint = new Map();
let lastDecoded = null;
diagHook = (level, text) => {
  const m = text.match(/^(\S+) buy (\S+) \((\S+)…\)$/);
  if (m) {
    const b = byMint.get(m[2]) ?? [...diag.buys.values()].find((x) => x.mint === m[2]);
    if (b) {
      byMint.set(b.mint, b);
      b.decoded = { at: Date.now(), snap: diagSnapshot() };
      lastDecoded = b;
    }
    return;
  }
  if (lastDecoded && Date.now() - lastDecoded.decoded.at < 50) {
    if (/^Paused: not copying buys/.test(text)) lastDecoded.early = 'paused (whole bot)';
    else if (/is paused \(too many losses/.test(text)) lastDecoded.early = 'wallet auto-paused after losses';
    else if (/^Not copying buys:/.test(text)) lastDecoded.early = `blocked: ${text.slice(19)}`;
    else if (/^Already holding/.test(text)) lastDecoded.early = 'already holding this coin';
    else if (/below the .* minimum/.test(text)) lastDecoded.early = 'trader buy below minimum';
    else if (/^Emergency stop: not copying buys/.test(text)) lastDecoded.early = 'emergency stop';
  }
  const es = text.match(/^Emergency stop: dropped the buy of (\S+) before it started/);
  if (es) {
    const b = byMint.get(es[1]) ?? [...diag.buys.values()].find((x) => x.mint === es[1]);
    if (b) b.early = 'emergency stop (dropped before it started)';
  }
  const g = text.match(/^Gave up loading transaction (\S+)/);
  if (g && diag.buys.has(g[1])) diag.buys.get(g[1]).readFailed = true;
};
const copiedSigs = new Set();
const skippedSigs = new Map();
const diagPoll = setInterval(() => {
  const t = app?.ctx?.bot?.trader;
  if (!t) return;
  if (diag.lastPaused !== t.state.paused) { (diag.pauseLog ??= []).push(`${elapsed()}m ${t.state.paused ? 'PAUSED' : 'resumed'} (phase ${phase.name}; last user msg: ${JSON.stringify(lastUserAction)})`); diag.lastPaused = t.state.paused; }
  for (const h of t.state.history.slice(-60)) if (h.side === 'buy' && h.traderSig) copiedSigs.add(h.traderSig);
  for (const k of (t.state.skips ?? []).slice(-40)) if (k.traderSig) skippedSigs.set(k.traderSig, k.reason);
}, 300);
function classify(b) {
  if (copiedSigs.has(b.sig)) return ['copied', 'copied'];
  if (skippedSigs.has(b.sig)) {
    const r = skippedSigs.get(b.sig);
    return ['rejected by a rule', /scam filter/.test(r) ? 'scam filter' : /higher than what they paid/.test(r) ? 'price ran up (no chasing)' : r.slice(0, 60)];
  }
  const fail = world.sent.find((x) => x.text.includes(b.mint) && /Couldn.t copy/.test(x.text));
  if (fail) return ['data unavailable', `couldn't copy: ${(fail.text.match(/Reason: (.*)/) ?? [])[1]?.slice(0, 60)}`];
  if (b.notified === false) return ['monitoring', `notification not delivered (${b.notifyError})`];
  if (b.readFailed) return ['data unavailable', 'bot could not read the transaction'];
  if (!b.decoded) return [b.notified ? 'monitoring' : 'test generation', b.notified ? 'notified, but the bot never decoded it' : 'never notified'];
  if (b.early) return [/paused|holding|minimum|auto-paused|blocked|emergency stop/.test(b.early) ? 'rejected by a rule' : 'other', b.early];
  const s = b.decoded.snap;
  if (s.open + s.pending >= s.maxpos) return ['rejected by a rule', `max open positions (${s.open}+${s.pending} of ${s.maxpos})`];
  if (s.lossLimit > 0 && -s.dayPnl >= s.lossLimit) return ['rejected by a rule', 'daily loss limit'];
  if (s.spent + 0.15 > s.dailyLimit) return ['rejected by a rule', 'daily spending limit'];
  return ['unexplained', `decoded, no record (snap ${JSON.stringify(s)})`];
}
// ---- deterministic checks (practice, or live against the fake chain only)
async function settle() {
  hold = true;
  await sleep(1500);
  await waitFor(() => app.ctx.bot && app.ctx.bot.trader.inFlight.size === 0, { what: 'no trade in flight', timeoutMs: 30_000 });
  // every message the simulated user already sent must be handled first (including replays after a restart)
  // The fake Telegram, like the real one, keeps an update until the bot confirms it with its next
  // request, which it makes only after handling it. Nothing left unconfirmed = everything handled.
  await waitFor(() => app.ctx.bot.tg.polledOnce && world.updates.length === 0, { what: 'bot caught up with Telegram', timeoutMs: 30_000 });
  await sleep(700);
}
const release = () => { hold = false; };
/** Holds only the simulated user, and waits until every message they already sent has been handled. */
async function quietUser() {
  userHold = true;
  await uiStepRunning;
  await waitFor(() => app.ctx.bot.tg.polledOnce && world.updates.length === 0, { what: 'bot caught up with Telegram (user held)', timeoutMs: 30_000 });
  await sleep(700);
}
const freeUser = () => { userHold = false; };
async function freeBot(mode) {
  await call('/api/pause', { paused: false });
  for (let i = 0; i < 6 && trader().positionsList(mode).length; i++) {
    await call('/api/sell', { mode, mint: 'all' }).catch(() => {});
    await sleep(400);
  }
  if (trader().positionsList(mode).length) throw new Error(`${trader().positionsList(mode).length} ${mode} positions could not be freed`);
  await waitFor(() => trader().inFlight.size === 0, { what: 'sells finished', timeoutMs: 15_000 });
  // after the sells: a losing sell can auto-pause a wallet, so resume wallets last
  for (const [a, w] of Object.entries(trader().state.wallets)) if (w.paused) await call('/api/wallets/resume', { address: a });
  const stillPaused = Object.values(trader().state.wallets).filter((w) => w.paused).map((w) => w.name);
  if (stillPaused.length) throw new Error(`wallets still paused: ${stillPaused.join(', ')}`);
  await waitFor(() => !trader().blockedReason, { what: 'no other-copy block', timeoutMs: 120_000 });
  const snap = diagSnapshot();
  if (snap.mode !== mode || snap.paused || snap.open || snap.spent + 1 > snap.dailyLimit) throw new Error(`bot not free to buy: ${JSON.stringify(snap)}`);
  return snap;
}
function cleanBuy(tr, label) {
  const sig = `d${sigN++}`;
  const mint = randomAddress();
  frozen.add(mint);
  const units = 1_000_000;
  const spentSol = (priceOf(mint) * units) / SOL;
  tr.holding.set(mint, units);
  world.balances.set(`${tr.a}:${mint}`, String(units));
  world.txs.set(sig, makeTx({ keys: [randomAddress(), tr.u, randomAddress()], pre: [3 * SOL, RENT, 0], post: [3 * SOL - 5000 - RENT, RENT, RENT], preTok: [tb(1, USDC_MINT, tr.a, 500_000_000)], postTok: [tb(1, USDC_MINT, tr.a, 500_000_000 - usdcRaw(spentSol)), tb(2, mint, tr.a, units)] }));
  diag.buys.set(sig, { sig, mint, trader: tr.a, name: `trader${traders.indexOf(tr)}`, phase: diag.phaseOf(), genAt: Date.now(), notified: null, decoded: null, outcome: null, scam: false, check: label });
  addSig(tr, sig);
  world.notifyLogs(tr.u, sig);
  diag.buys.get(sig).notified = true;
  return { sig, mint };
}
function cleanSell(tr, mint) {
  const sig = `d${sigN++}`;
  const held = tr.holding.get(mint);
  world.txs.set(sig, makeTx({ keys: [randomAddress(), tr.u, randomAddress()], pre: [3 * SOL, RENT, RENT], post: [3 * SOL - 5000, RENT, RENT], preTok: [tb(1, USDC_MINT, tr.a, 100_000_000), tb(2, mint, tr.a, held)], postTok: [tb(1, USDC_MINT, tr.a, 100_000_000 + usdcRaw((priceOf(mint) * held) / SOL))] }));
  tr.holding.delete(mint);
  world.balances.delete(`${tr.a}:${mint}`);
  addSig(tr, sig);
  world.notifyLogs(tr.u, sig);
}
const buyEntry = (sig) => trader().state.history.find((h) => h.side === 'buy' && h.traderSig === sig);
const cleanTraders = () => traders.filter((t) => !t.dumper);
async function copyCheck(label, mode) {
  startPhase(`copy check: ${label}`);
  const r = { check: `copy: ${label}`, mode, sent: 0, copied: 0, signedAndSent: 0, problems: [] };
  await settle();
  try {
    r.botBefore = await freeBot(mode);
    if (FAULT === 'copycheck-paused' && label === 'start') await call('/api/pause', { paused: true });
    for (let i = 0; i < 5; i++) {
      const { sig } = cleanBuy(cleanTraders()[i % cleanTraders().length], label);
      r.sent++;
      try {
        await waitFor(() => buyEntry(sig), { what: `copy of ${sig}`, timeoutMs: 15_000 });
        r.copied++;
        if (mode === 'live' && buyEntry(sig).sig) r.signedAndSent++;
      } catch {
        r.problems.push(`${sig}: ${classify(diag.buys.get(sig)).join(': ')}`);
      }
      await sleep(400);
    }
  } catch (e) {
    r.problems.push(e.message);
  }
  release();
  checks.push(r);
  if (r.copied !== 5 || (mode === 'live' && r.signedAndSent !== 5)) violate('copy check', `${label}: ${JSON.stringify(r)}`);
  log('CHECK', JSON.stringify(r));
}
/**
 * Step 4e under load: a deterministic emergency stop and resume while trader traffic runs at about three
 * times its usual rate (the simulated user is held so nothing else touches the stop or the pause).
 * During the stop: no buy starts, no automatic sale runs (a position pushed below its stop-loss stays
 * open), deterministic buys are refused with the stop as the recorded reason, and the stop is on disk.
 * After the two-step resume: the stop-loss sale runs and buys are copied again (copy check).
 */
async function emergencyStopCheck() {
  startPhase('emergency stop');
  const STOP_MS = 30_000;
  const r = { check: 'emergency stop under heavy activity', stoppedBy: 'dashboard', savedToDisk: false, tradesDuringStop: 0, boughtDuringStop: [], soldAutomaticallyDuringStop: [], refusedWhileStopped: 0, heldPastStopLoss: null, stillStopped: null, resumedBy: 'offer + confirm', soldAfterResume: null, problems: [] };
  const t = trader();
  let stopAt = null;
  try {
    await quietUser();
    // A fresh position to watch, bought with all traffic held: not in flight, no failed sale, its
    // wallet not paused. Its trader then stops trading it (their tokens stay, so no missed-sell check
    // fires): only the bot's own stop-loss can close it.
    hold = true;
    await sleep(1500);
    await waitFor(() => t.inFlight.size === 0, { what: 'no trade in flight', timeoutMs: 30_000 });
    await call('/api/pause', { paused: false });
    // the "two copies" phase just before can leave its block on for a while (as in freeBot)
    await waitFor(() => !t.blockedReason, { what: 'no other-copy block', timeoutMs: 120_000 });
    const tr = cleanTraders()[0];
    if (t.state.wallets[tr.a]?.paused) await call('/api/wallets/resume', { address: tr.a });
    const open = t.positionsList('practice');
    if (open.length >= t.settings().maxOpenPositions) {
      const p = open[0];
      await call('/api/sell', { mode: 'practice', mint: p.mint, openedAt: p.openedAt });
      await waitFor(() => !t.book('practice')[p.mint], { what: 'a free position slot', timeoutMs: 15_000 });
    }
    const { sig, mint } = cleanBuy(tr, 'emergency stop: position to watch');
    await waitFor(() => buyEntry(sig), { what: 'a position to watch', timeoutMs: 15_000 }).catch((e) => {
      throw new Error(`${e.message} (${classify(diag.buys.get(sig)).join(': ')})`);
    });
    const w = { mint, openedAt: t.book('practice')[mint].openedAt };
    for (const x of traders) x.holding.delete(mint);
    release(); // trader traffic and chaos back on
    await sleep(3000);
    const inFlightAtStop = new Set(t.inFlight.keys());
    const res = await call('/api/emergency-stop', {});
    for (const k of t.inFlight.keys()) inFlightAtStop.add(k); // anything that passed the bot's gates just before the stop
    stopAt = res.at;
    const disk = JSON.parse(fs.readFileSync(path.join(root, 'data', 'state.json'), 'utf8'));
    r.savedToDisk = disk.emergencyStop?.at === stopAt;
    if (!r.savedToDisk) r.problems.push('the stop was not on the disk when it was confirmed');
    // below the stop-loss: worth 20% of what it cost
    const pos = t.book('practice')[w.mint];
    if (!pos) throw new Error('the watched position closed before the stop');
    price.set(w.mint, (0.2 * pos.costSol * SOL) / Number(pos.amount));
    // heavy activity: extra trader traffic on top of the usual loop, plus deterministic buys
    const until = Date.now() + STOP_MS;
    const burst = (async () => {
      while (Date.now() < until) {
        await traderStep().catch(() => {});
        r.tradesDuringStop++;
        await sleep(40 + Math.random() * 60);
      }
    })();
    const refused = [];
    for (let i = 0; i < 3; i++) {
      await sleep(STOP_MS / 4);
      refused.push(cleanBuy(cleanTraders()[(i + 1) % cleanTraders().length], 'emergency stop: must be refused'));
    }
    await burst;
    await sleep(2000);
    // Every trade recorded since the stop (by time: the history is capped at 300 entries). A trade in
    // flight at the stop may finish: one entry for each such coin.
    const allowed = new Set(inFlightAtStop);
    for (const h of t.state.history.filter((x) => x.t >= stopAt)) {
      const k = `${h.mode}:${h.mint}`;
      if (allowed.delete(k)) continue;
      if (h.side === 'buy') r.boughtDuringStop.push(h.mint.slice(0, 6));
      else r.soldAutomaticallyDuringStop.push(`${h.mint.slice(0, 6)} (${h.reason ?? '?'})`);
    }
    for (const { sig: s } of refused) {
      const [cat, why] = classify(diag.buys.get(s));
      if (cat === 'rejected by a rule' && /emergency stop/.test(why)) r.refusedWhileStopped++;
      else r.problems.push(`${s} during the stop: ${cat}: ${why}`);
    }
    const still = t.book('practice')[w.mint];
    r.heldPastStopLoss = !!still && still.openedAt === w.openedAt;
    r.stillStopped = !!t.emergencyStop() && t.emergencyStop().at === stopAt;
    if (r.boughtDuringStop.length) r.problems.push(`bought during the stop: ${r.boughtDuringStop.join(', ')}`);
    if (r.soldAutomaticallyDuringStop.length) r.problems.push(`sold automatically during the stop: ${r.soldAutomaticallyDuringStop.join(', ')}`);
    if (!r.heldPastStopLoss) r.problems.push('the position below its stop-loss was sold during the stop');
    if (!r.stillStopped) r.problems.push('the stop was lifted without the two-step resume');
    // resume: offer, then confirm with the offer's id
    const offer = await call('/api/emergency-stop/offer', {});
    await call('/api/emergency-stop/resume', { confirm: true, id: offer.id });
    if (t.emergencyStop()) r.problems.push('still stopped after the confirmed resume');
    // The exit check runs every 20 s; a failed sale (the chaos fails about 5% of calls) waits 2 minutes.
    try {
      await waitFor(() => !t.book('practice')[w.mint], { what: 'stop-loss sale after the resume', timeoutMs: 170_000 });
      const sale = t.state.history.find((h) => h.side === 'sell' && h.mint === w.mint && h.t > stopAt);
      r.soldAfterResume = sale ? sale.reason ?? 'sold' : 'closed';
      if (!sale || !/stop-loss/.test(sale.reason ?? '')) r.problems.push(`after the resume the position closed, but not by its stop-loss (${r.soldAfterResume})`);
    } catch (e) {
      r.soldAfterResume = false;
      r.problems.push(e.message);
    }
  } catch (e) {
    r.problems.push(e.message);
  } finally {
    release();
    freeUser();
    // never leave the stop on for the rest of the run: later phases would fail for this reason
    if (stopAt != null && t.emergencyStop()?.at === stopAt) {
      const offer = await call('/api/emergency-stop/offer', {}).catch(() => null);
      if (offer) await call('/api/emergency-stop/resume', { confirm: true, id: offer.id }).catch((e) => r.problems.push(`resume after an error failed: ${e.message}`));
    }
  }
  checks.push(r);
  if (r.problems.length) violate('emergency stop', JSON.stringify(r));
  log('CHECK', JSON.stringify(r));
  await copyCheck('after the emergency stop', 'practice');
  startPhase('practice after the emergency stop');
}
async function pauseCheck() {
  startPhase('pause check');
  const r = { check: 'pause/resume', boughtBeforePause: false, pausedBy: '/pause typed in Telegram', rejectedWhilePaused: 0, sellCopiedWhilePaused: false, resumedBy: 'Resume button tapped in Telegram', copiedAfterResume: 0, problems: [] };
  await settle();
  try {
    await freeBot('practice');
    const trs = cleanTraders();
    const held = cleanBuy(trs[0], 'pause check: hold one coin');
    await waitFor(() => buyEntry(held.sig), { what: 'coin bought before the pause', timeoutMs: 15_000 }).catch((e) => {
      throw new Error(`${e.message} (${classify(diag.buys.get(held.sig)).join(': ')})`);
    });
    r.boughtBeforePause = true;
    world.say('/pause');
    await waitFor(() => trader().state.paused, { what: 'paused by /pause', timeoutMs: 15_000 });
    for (let i = 0; i < 3; i++) {
      const { sig } = cleanBuy(trs[(i + 1) % trs.length], 'pause check: while paused');
      const b = diag.buys.get(sig);
      await waitFor(() => b.decoded && b.early, { what: `decision on ${sig}`, timeoutMs: 10_000 }).catch(() => {});
      await sleep(300);
      if (b.early === 'paused (whole bot)' && !buyEntry(sig)) r.rejectedWhilePaused++;
      else r.problems.push(`${sig} while paused: ${classify(b).join(': ')}`);
    }
    cleanSell(trs[0], held.mint);
    await waitFor(() => !trader().book('practice')[held.mint], { what: 'sell copied while paused', timeoutMs: 15_000 });
    r.sellCopiedWhilePaused = true;
    const before = world.sent.length;
    world.say('/status');
    const msg = await waitFor(() => world.sent.slice(before).find((m) => world.buttons(m).some((b) => b.callback_data === 'pause:0')), { what: 'status message with a Resume button', timeoutMs: 15_000 });
    if (FAULT !== 'resume-ignored') world.tap('pause:0', msg.id);
    await waitFor(() => !trader().state.paused, { what: 'resumed by the button', timeoutMs: 15_000 });
    for (let i = 0; i < 3; i++) {
      const { sig } = cleanBuy(trs[(i + 2) % trs.length], 'pause check: after resume');
      try {
        await waitFor(() => buyEntry(sig), { what: `copy of ${sig}`, timeoutMs: 15_000 });
        r.copiedAfterResume++;
      } catch {
        r.problems.push(`${sig} after resume: ${classify(diag.buys.get(sig)).join(': ')}`);
      }
      await sleep(400);
    }
  } catch (e) {
    r.problems.push(e.message);
  }
  release();
  checks.push(r);
  if (!r.boughtBeforePause || r.rejectedWhilePaused !== 3 || !r.sellCopiedWhilePaused || r.copiedAfterResume !== 3) violate('pause check', JSON.stringify(r));
  log('CHECK', JSON.stringify(r));
}
const schedule = [
  [at(2), async () => {
    hold = true; // the same conditions as the end measurement: no traffic, no simulated user
    await uiReference('start');
    release();
  }],
  [at(4), async () => {
    startPhase('features on');
    await setSettings({ ladder: 40, autopause: 3, smartsize: 1, maxcoin: 0.15, trail: 30, sl: 50, buy: 0.1 });
    phase.maxcoinOn = Date.now();
  }],
  [at(6.5), async () => {
    await pauseCheck();
    startPhase('features on (after pause check)');
  }],
  [at(9), async () => {
    startPhase('restart');
    const t = trader();
    const before = { pos: { practice: Object.keys(t.book('practice')).sort(), live: Object.keys(t.book('live')).sort() }, stats: JSON.stringify(t.state.stats), wallets: JSON.stringify(Object.entries(t.state.wallets).map(([a, w]) => [a, w.name, !!w.paused, w.buySol ?? null])) };
    // let in-flight trades finish first, like closing the app normally
    await waitFor(() => t.inFlight.size === 0, { what: 'quiet moment', timeout: 20000 }).catch(() => log('restart: trades still in flight, stopping anyway'));
    const b2 = { pos: { practice: Object.keys(t.book('practice')).sort(), live: Object.keys(t.book('live')).sort() }, stats: JSON.stringify(t.state.stats) };
    const gap = { kind: 'restart (bot deliberately stopped)', from: Date.now(), to: null };
    gapWindows.push(gap);
    const oldBot = app.ctx.bot;
    await app.stop();
    // anything still finishing inside the stopped copy must be done before we read what it saved
    await waitFor(() => oldBot.trader.inFlight.size === 0, { what: 'stopped copy idle', timeoutMs: 20_000 }).catch(() => log('restart: stopped copy still busy'));
    await sleep(400);
    // R2 (L20 fixed): stop() made the final save and a stopped copy never writes again. Check that,
    // instead of saving from the test and switching the stopped copy's saves off as before.
    try {
      oldBot.store.saveNow();
      violate('restart', 'the stopped copy still saved after stop (L20)');
    } catch (e) {
      if (!/the bot has stopped/.test(e.message)) violate('restart', `unexpected save error after stop: ${e.message}`);
    }
    if (oldBot.store.unsaved) log('restart: the stopped copy changed something after its final save (not saved, as when the app exits)');
    const stateFile = path.join(root, 'data', 'state.json');
    // What the stopped copy actually saved is what the new copy must load.
    const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const savedAtStop = { pos: { practice: Object.keys(disk.positions?.practice ?? {}).sort(), live: Object.keys(disk.positions?.live ?? {}).sort() }, stats: JSON.stringify(disk.stats), wallets: JSON.stringify(Object.entries(disk.wallets ?? {}).map(([a, w]) => [a, w.name, !!w.paused, w.buySol ?? null])) };
    writeLiveFixture(stateFile);
    const preparedBytes = fs.readFileSync(stateFile);
    savedAtStop.pos.live = [...savedAtStop.pos.live, ...liveFixture.map((f) => f.mint)].sort();
    log('app stopped; prepared', liveFixture.length, 'live positions and a saved live mode in the state file; starting again');
    const noticesBefore = world.sent.length;
    await sleep(2500);
    // The new copy must load exactly the prepared file: any change since it was written fails the test.
    if (!fs.readFileSync(stateFile).equals(preparedBytes)) violate('restart', 'the prepared state file changed before the new copy started (something wrote it after the old copy stopped)');
    app = await startApp();
    await waitFor(() => app.ctx.bot, { what: 'bot after restart' });
    installLiveStandIn(app.ctx.bot.trader);
    if (app.ctx.bot.trader.state.mode !== 'practice') violate('live', 'the bot is not in practice after the restart');
    try {
      await waitFor(() => world.sent.slice(noticesBefore).some((m) => /Bot started/.test(m.text) && /Before this restart you were in 💰 live mode/.test(m.text) && /4 live/.test(m.text)), { what: 'startup notice after a restart from live', timeoutMs: 30_000 });
    } catch (e) {
      violate('startup notice', e.message);
    }
    await waitFor(() => app.ctx.bot.stream.isOpen(), { what: 'feed open after restart', timeoutMs: 20_000 }).catch(() => {});
    gap.to = Date.now();
    const t2 = trader();
    const after = { pos: { practice: Object.keys(t2.book('practice')).sort(), live: Object.keys(t2.book('live')).sort() }, stats: JSON.stringify(t2.state.stats), wallets: JSON.stringify(Object.entries(t2.state.wallets).map(([a, w]) => [a, w.name, !!w.paused, w.buySol ?? null])) };
    void b2;
    const same = JSON.stringify(savedAtStop.pos) === JSON.stringify(after.pos) && savedAtStop.stats === after.stats && savedAtStop.wallets === after.wallets;
    phase.restartOk = same;
    if (!same) {
      fs.writeFileSync(path.join(OUT, 'restart-diff.json'), JSON.stringify({ savedAtStop, after }, null, 1));
      violate('restart', `state changed across restart (full diff in restart-diff.json): positions ${JSON.stringify(savedAtStop.pos) === JSON.stringify(after.pos) ? 'same' : 'DIFFER'}, stats ${savedAtStop.stats === after.stats ? 'same' : 'DIFFER'}, wallets ${savedAtStop.wallets === after.wallets ? 'same' : 'DIFFER'}`);
    }
    log('restart ok:', same, `(${after.pos.practice.length} practice positions kept)`);
    await copyCheck('after restart', 'practice');
    startPhase('after restart');
  }],
  [at(10), async () => {
    startPhase('live positions watched, sales blocked (safety lock, bot in practice)');
    const t = trader();
    const r = { check: 'live positions watched, sales blocked', exits: {}, problems: [] };
    const [sl, copied, missed, kept] = liveFixture;
    price.set(sl.mint, 40); // −60%: under the 50% stop-loss
    copied.tr.holding.set(copied.mint, 1_000_000);
    cleanSell(copied.tr, copied.mint); // the trader sells everything: copied
    missed.tr.holding.delete(missed.mint); // the trader sold where the bot can't see it: the missed-sell check
    world.balances.delete(`${missed.tr.a}:${missed.mint}`);
    // R1.3 requirement change (approved): the safety lock refuses every live sale until R4. These three
    // triggers used to sell through the stand-in; now each must be recorded as a blocked exit of the
    // right kind and reason, with the position kept unchanged and nothing sold.
    const kinds = { 'stop-loss': ['stop-loss', /stop-loss/], 'copied sell': ['copied', /sold everything/], 'missed sell': ['missed-sell', /no longer holds/] };
    for (const f of [sl, copied, missed]) {
      const [kind, why] = kinds[f.expect];
      try {
        const rec = await waitFor(() => (t.state.walletRecovery?.blockedExits ?? []).find((b) => b.mint === f.mint && b.kind === kind), { what: `${f.expect} of ${f.mint.slice(0, 6)} blocked`, timeoutMs: 240_000, intervalMs: 500 });
        const ok = why.test(rec.lastReason ?? '') && t.book('live')[f.mint]?.amount === '1000000';
        r.exits[f.expect] = ok ? 'blocked' : `blocked, but reason ${rec.lastReason} / position ${JSON.stringify(t.book('live')[f.mint] ?? null)}`;
        if (!ok) r.problems.push(`${f.expect}: ${r.exits[f.expect]}`);
      } catch (e) {
        r.exits[f.expect] = 'not blocked';
        r.problems.push(`${f.expect}: ${e.message}`);
      }
    }
    for (const f of liveFixture) if (!t.book('live')[f.mint]) r.problems.push(`the live position ${f.mint.slice(0, 6)} vanished`);
    if (liveSwaps.length) r.problems.push(`${liveSwaps.length} live swap requests (must be 0)`);
    r.liveSells = liveSwaps.filter((x) => x.side === 'sell').length;
    r.liveBuyAttempts = liveBuyAttempts;
    r.mode = t.state.mode;
    if (r.mode !== 'practice') r.problems.push(`mode ${r.mode}`);
    phase.liveExitsOk = r.problems.length === 0;
    if (!phase.liveExitsOk) violate('live exits', JSON.stringify(r));
    checks.push(r);
    log('CHECK', JSON.stringify(r));
    startPhase('practice traffic, live positions watched');
  }],
  [at(14), async () => {
    startPhase('feed outages');
    for (let i = 0; i < 3; i++) {
      const gap = { kind: 'feed outage (deliberate)', from: Date.now(), to: null };
      gapWindows.push(gap);
      world.ws?.close?.();
      log('feed connection dropped');
      const t = Date.now();
      await waitFor(() => !app.ctx.bot.stream.isOpen(), { what: 'feed noticed the drop', timeout: 10_000 }).catch(() => log('feed: drop not noticed within 10 s'));
      try {
        await waitFor(() => app.ctx.bot.stream.isOpen(), { what: 'feed back', timeout: 45_000 });
        log(`feed back after ${((Date.now() - t) / 1000).toFixed(1)} s`);
        gap.to = Date.now();
      } catch {
        violate('feed', 'did not reconnect within 45 s');
      }
      await sleep(15_000);
    }
  }],
  [at(15.5), async () => {
    startPhase('two copies');
    await call('/api/mode', { mode: 'practice' });
    world.telegramConflict = true;
    phase.conflictOn = Date.now();
    log('another copy of the bot "starts" (Telegram conflict on)');
  }],
  [at(17), async () => {
    world.telegramConflict = false;
    phase.conflictOff = Date.now();
    startPhase('practice again');
    log('conflict over');
    await setSettings({ ladder: 0, maxcoin: 0 });
    phase.maxcoinOff = Date.now();
  }],
  [at(18), async () => {
    await emergencyStopCheck();
  }],
  [at(19), async () => {
    startPhase('panic sell');
    try {
      await quietUser(); // a random /resume must not reopen buys while Sell all runs
      await call('/api/pause', { paused: true });
      await sleep(3000);
      let n = 0;
      for (let i = 0; i < 4; i++) {
        const left = trader().positionsList('practice').length;
        if (!left) break;
        const r = await call('/api/sell', { mode: 'practice', mint: 'all' }).catch((e) => ({ error: e.message }));
        n++;
        log('panic sell try', n, JSON.stringify(r));
        await sleep(5000);
      }
      const left = trader().positionsList('practice').length;
      phase.panicOk = left === 0;
      if (left) violate('panic', `${left} practice positions still open after Sell all`);
      await call('/api/pause', { paused: false });
    } finally {
      freeUser();
    }
  }],
];

// ------------------------------------------------------------------ the fake Telegram user
const CMDS = ['/status', '/positions', '/wallets', '/pnl', '/today', '/team', '/settings', '/help', '👛 Wallets', '📊 Positions', '🤖 Team', 'ℹ️ Status', '/set buy 0.1', '/set trail 25', '/sell 1', '/size trader1 0.12', 'hello there', 'how is it going'];
const tgCounts = { said: 0, tapped: 0 };
async function telegramStep() {
  const r = Math.random();
  if (r < 0.55) {
    const c = CMDS[Math.floor(Math.random() * CMDS.length)];
    world.say(c);
    tgCounts.said++;
  } else if (r < 0.62) {
    world.say(`/check ${traders[Math.floor(Math.random() * traders.length)].a}`);
    tgCounts.said++;
  } else if (r < 0.66) {
    world.say(Math.random() < 0.5 ? '/pause' : '/resume');
    tgCounts.said++;
  } else if (r < 0.69) {
    world.say('/resume trader5');
    tgCounts.said++;
  } else {
    // tap a button under one of the last messages (never: remove wallet, add wallet, settings, live/practice
    // switches, or the Step 4 emergency stop and its resume buttons: a random 🛑 tap would stop all automatic
    // trading for the rest of the run, which this test's phases rely on; the stop has its own tests)
    const recent = world.sent.slice(-15).filter((m) => m.markup?.inline_keyboard);
    const opts = recent.flatMap((m) => m.markup.inline_keyboard.flat().map((b) => ({ m, b }))).filter(({ b }) => b.callback_data && !/^(rm|add|set|live|prac|mode|go|estop|es[?!-])/.test(b.callback_data) && !/live|practice/i.test(b.text));
    if (!opts.length) return;
    const { m, b } = opts[Math.floor(Math.random() * opts.length)];
    world.tap(b.callback_data, m.id);
    tgCounts.tapped++;
  }
}

// ------------------------------------------------------------------ the dashboard, used like the app does
const apiLat = [];
// Stage F: every dashboard reply time and event-loop delay, with its time and phase.
const timing = { api: [], lag: [] };
let lastState = null;
async function stateStep() {
  const t = Date.now();
  try {
    lastState = await call('/api/state');
    apiLat.push(Date.now() - t);
    timing.api.push({ t: Date.now(), ms: Date.now() - t, phase: phase.name });
  } catch (e) {
    if (phase.name !== 'restart') violate('api', `/api/state failed: ${e.message}`);
  }
}
async function appStep(k) {
  try {
    if (k % 20 === 0) await call('/api/positions/values', {});
    if (k % 45 === 0) {
      const S = lastState;
      const list = S?.positions?.[S.mode] ?? [];
      const p = list[Math.floor(Math.random() * list.length)];
      // L19 (R1.3): a dashboard sale names the exact position it was shown for (as the page does).
      if (p) await call('/api/sell', { mode: S.mode, mint: p.mint, openedAt: p.openedAt }).catch(() => {});
    }
    if (k % 110 === 0) {
      // Since v4.6.2 the check runs in the background: ask, then wait for it like the screen does.
      const address = traders[Math.floor(Math.random() * traders.length)].a;
      let r = await call('/api/wallets/report', { address, fresh: true, wait: 1500 });
      for (let i = 0; i < 60 && r.status === 'running'; i++) r = await call('/api/wallets/report', { address, wait: 1500 });
      if (r.status === 'error') log(`report card error: ${r.error}`);
      else if (!r.card?.grade) violate('report', `report card without a grade (status ${r.status})`);
      else log(`report card: grade ${r.card.grade}, ${r.card.finished ?? 0} finished trades`);
    }
  } catch (e) {
    if (!/already closed|not running|Bad mode/.test(e.message) && phase.name !== 'restart') log('app call failed:', e.message);
  }
}

// ------------------------------------------------------------------ rules checked every second
const ladderSells = new Map();
const tgPerMinute = new Map();
let lastSentCount = 0;
let maxLag = 0;
let lastTick = Date.now();
const lagTimer = setInterval(() => {
  const now = Date.now();
  maxLag = Math.max(maxLag, now - lastTick - 200);
  timing.lag.push({ t: now, ms: Math.max(0, now - lastTick - 200), phase: phase.name });
  if (now - lastTick - 200 > 2000) violate('lag', `event loop blocked for ${now - lastTick - 200} ms`);
  lastTick = now;
}, 200);
const heap = [];
function checkRules() {
  const bot = app.ctx.bot;
  if (!bot) return;
  const t = bot.trader;
  const s = t.settings();
  for (const m of ['practice', 'live']) {
    const open = t.positionsList(m);
    if (open.length > s.maxOpenPositions) violate('limits', `${m}: ${open.length} open > max ${s.maxOpenPositions}`);
    if (t.daily().spent[m] > dailyCap(t, s) + 1e-9) violate('limits', `${m}: spent ${t.daily().spent[m]} > daily ${dailyCap(t, s)} (setting ${s.dailyLimitSol}, hard ${t.hardLimits.maxDailySol})`);
    for (const p of open) {
      if (!(p.costSol > 0) || !(BigInt(p.amount) > 0n)) violate('positions', `bad position ${m} ${p.mint.slice(0, 6)} cost ${p.costSol} amount ${p.amount}`);
      if (p.spark && (p.spark.length > 60 || p.spark.some((x) => !Number.isFinite(x)))) violate('spark', `bad price history on ${p.mint.slice(0, 6)}`);
      if (m === 'live' && bal(`${botAddress}:${p.mint}`) === 0n && !t.inFlight.has(`live:${p.mint}`)) {
        // allowed briefly (sold or being sold); the bot removes it on its next look
      }
    }
  }
  if (t.state.history.length > 300) violate('state', 'history longer than 300');
  // v4.7 bot vs trader: every finished coin has a trip with sane numbers.
  for (const m of ['practice', 'live']) {
    const trips = t.state.trips?.[m] ?? [];
    if (trips.length > 100) violate('trips', `${m}: more than 100 trips`);
    for (const x of trips) {
      if (!(x.boughtSol > 0) || !Number.isFinite(x.pnlSol)) violate('trips', `bad trip ${m} ${x.mint.slice(0, 6)} bought ${x.boughtSol} pnl ${x.pnlSol}`);
      if (x.trader?.buyPrice != null && !(x.trader.buyPrice > 0)) violate('trips', `bad trader price on ${x.mint.slice(0, 6)}`);
      const v = vsTripView(x);
      if (v.traderPct != null && !Number.isFinite(v.traderPct)) violate('trips', `trader % not finite on ${x.mint.slice(0, 6)}`);
      if (v.botPct != null && Math.abs(v.botPct - x.pnlSol / x.boughtSol) > 1e-9) violate('trips', 'bot % mismatch');
    }
    const closes = t.state.history.filter((h) => h.mode === m && h.side === 'sell').length;
    tripCounts[m] = trips.length;
    if (trips.length > closes) violate('trips', `${m}: ${trips.length} trips but only ${closes} sells`);
  }
  if ((t.state.skips ?? []).length > 100) violate('state', 'skips longer than 100');
  const now = Date.now();
  // paused wallets: remember when each one was paused, then check no buy happened in that window
  for (const [a, w] of Object.entries(t.state.wallets)) {
    const list = pauses.get(a) ?? [];
    const last = list[list.length - 1];
    if (w.paused && (!last || last.to)) list.push({ from: w.pausedAt ?? now, to: null });
    if (!w.paused && last && !last.to) last.to = now;
    pauses.set(a, list);
  }
  for (const h of t.state.history) {
    if (h.side === 'buy') {
      for (const win of pauses.get(h.source) ?? []) if (h.t > win.from + 2000 && h.t < (win.to ?? Infinity) - 1500) violate('autopause', `bought ${h.symbol ?? h.mint.slice(0, 6)} from paused ${t.walletName(h.source)}`);
      if (phase.maxcoinOn && h.t > phase.maxcoinOn + 3000 && (!phase.maxcoinOff || h.t < phase.maxcoinOff) && h.sol > 0.15 + 1e-6) violate('maxcoin', `buy of ${h.sol} SOL while max per coin was 0.15`);
      if (phase.conflictOn && h.t > phase.conflictOn + 8000 && h.t < (phase.conflictOff ?? Infinity)) violate('two copies', `bought ${h.symbol ?? ''} while another copy was running`);
    }
    if (h.side === 'sell' && /ladder/.test(h.reason ?? '')) {
      const k = `${h.mode}:${h.mint}:${h.t}`;
      ladderSells.set(k, `${h.mode}:${h.mint}`);
    }
  }
  const perPos = {};
  for (const v of ladderSells.values()) perPos[v] = (perPos[v] ?? 0) + 1;
  for (const [k, n] of Object.entries(perPos)) if (n > 1) violate('ladder', `${k.slice(0, 20)} was ladder-sold ${n} times`);
  const minute = Math.floor((now - T0) / 60000);
  tgPerMinute.set(minute, (tgPerMinute.get(minute) ?? 0) + (world.sent.length - lastSentCount));
  lastSentCount = world.sent.length;
}
let diskChecks = 0;
function checkDisk() {
  try {
    JSON.parse(fs.readFileSync(path.join(root, 'data', 'state.json'), 'utf8'));
    diskChecks++;
  } catch (e) {
    if (phase.name !== 'restart') violate('disk', `state.json unreadable: ${e.message}`);
  }
}

// ------------------------------------------------------------------ a real browser using the screen
const chromePort = 9600 + Math.floor(Math.random() * 50);
// Mandatory (tools/security/README.md): Chrome only behind the network trap, after its self-check passed.
const { launchTrappedChrome } = await import('../../tools/security/chrome-trap.mjs');
const trapped = await launchTrappedChrome({ args: [`--remote-debugging-port=${chromePort}`, '--window-size=1920,1080', '--user-data-dir=/tmp/chrome-grand-' + Date.now(), 'about:blank'] });
const chrome = trapped.chrome;
// Close Chrome however this run ends, including failures (a leftover Chrome slows later runs).
process.on('exit', () => {
  try {
    chrome.kill('SIGKILL');
  } catch {}
});
log('chrome trap self-check', JSON.stringify({ ok: trapped.check.ok, page: trapped.check.pageSaw, probeCaught: trapped.check.probeCaught, local: trapped.check.local }));
let targets;
for (let i = 0; i < 60; i++) {
  try {
    targets = await (await realFetch(`http://127.0.0.1:${chromePort}/json`)).json();
    if (targets.length) break;
  } catch {}
  await sleep(250);
}
const ws = new WebSocket(targets.find((x) => x.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let cdpId = 0;
const cdpPending = new Map();
const uiErrors = [];
const netReq = new Map();
const net = { localOk: 0, localBad: 0, localBadList: [], localFailed: 0, localFailedList: [], outside: [], outsideFailed: [] };
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && cdpPending.has(msg.id)) (cdpPending.get(msg.id)(msg), cdpPending.delete(msg.id));
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    const text = d.exception?.description || d.text;
    uiErrors.push(text);
    violate('screen', `script error: ${String(text).slice(0, 200)}`);
  }
  if (msg.method === 'Network.requestWillBeSent') netReq.set(msg.params.requestId, msg.params.request.url);
  if (msg.method === 'Network.responseReceived') {
    const u = new URL(msg.params.response.url);
    const local = ['localhost', '127.0.0.1'].includes(u.hostname) || u.protocol === 'data:';
    if (local) (msg.params.response.status < 400 ? net.localOk++ : (net.localBad++, net.localBadList.push(`${msg.params.response.status} ${u.pathname}`)));
    else net.outside.push(msg.params.response.url);
  }
  if (msg.method === 'Network.loadingFailed') {
    const url = netReq.get(msg.params.requestId) ?? '?';
    let local = false;
    try { local = ['localhost', '127.0.0.1'].includes(new URL(url).hostname); } catch {}
    if (local) (net.localFailed++, net.localFailedList.push(`${elapsed()}m [phase ${phase.name}] ${msg.params.errorText} ${url.slice(0, 80)} canceled=${!!msg.params.canceled}`));
    else net.outsideFailed.push(`${msg.params.errorText} ${url.slice(0, 80)}`);
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') violate('screen', `console error: ${JSON.stringify(msg.params.args).slice(0, 200)}`);
});
const cdp = (method, params = {}) => new Promise((r) => {
  const i = ++cdpId;
  cdpPending.set(i, r);
  ws.send(JSON.stringify({ id: i, method, params }));
});
const js = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
const shot = async (name) => {
  const s = await cdp('Page.captureScreenshot', { format: 'png' });
  if (s.result?.data) fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(s.result.data, 'base64'));
};
await cdp('Runtime.enable');
await cdp('Page.enable');
await cdp('Network.enable');
await cdp('Performance.enable');
await cdp('Page.navigate', { url: `http://localhost:${PORT}/` });
// One fixed viewport for the whole run (the window is also opened at 1920x1080).
await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
await sleep(4000);
const uiMetrics = [];
const UI_ACTIONS = [
  `document.querySelector('#tabs [data-tab="overview"]').click()`,
  `document.querySelector('#tabs [data-tab="chat"]').click()`,
  `document.querySelector('#tabs [data-panel="wallets"]').click()`,
  `document.querySelector('#tabs [data-panel="settings"]').click()`,
  ...['positions', 'results', 'wallets', 'settings', 'team', 'money'].map((v) => `document.querySelector('#side-nav [data-view="${v}"]').click()`),
  `document.querySelector('#panel-close')?.click()`,
  `document.querySelector('#panel-body') && (document.querySelector('#panel-body').scrollTop = 99999)`,
  `[...document.querySelectorAll('#head-actions button')].find((b) => /Sounds and pop-ups/.test(b.title))?.click()`,
  `(() => { const b = [...document.querySelectorAll('#head-actions button')].find((x) => /Sell all/.test(x.textContent)); if (!b) return; b.click(); setTimeout(() => [...document.querySelectorAll('#modal-box button')].find((x) => x.textContent === 'Cancel')?.click(), 600); })()`,
  `(() => { document.querySelector('#tabs [data-tab="chat"]').click(); const i = document.querySelector('#input'); i.value = ['how am I doing', 'is my team working', 'what do I hold', 'which wallet is best', 'results'][Math.floor(Math.random() * 5)]; document.querySelector('#composer').requestSubmit(); })()`,
  `(() => { document.querySelector('#side-nav [data-view="wallets"]').click(); setTimeout(() => { const i = document.querySelector('#panel-body input.field'); if (!i) return; i.value = ${JSON.stringify(traders.map((x) => x.a))}[Math.floor(Math.random() * 6)]; [...document.querySelectorAll('#panel-body button')].find((b) => b.textContent === 'Check')?.click(); }, 500); })()`,
  `document.querySelector('.blip')?.click()`,
  `document.querySelector('.agent')?.click()`,
];
const uiCounts = {};
async function uiStep() {
  const i = Math.floor(Math.random() * UI_ACTIONS.length);
  uiCounts[i] = (uiCounts[i] ?? 0) + 1;
  await js(`try { ${UI_ACTIONS[i]} } catch (e) { console.warn(e) }`);
}
// The screen-leak check compares two REFERENCE measurements of the same dashboard state, one early in
// the run and one at the end. (It used to compare two snapshots of whatever screen the simulated user
// had open, so the result depended on which screens those were.) For each reference: random traffic
// and the simulated user are held, the current dashboard action finishes, dialogs are closed with
// Cancel only (never an action button), the side panel is closed, the Overview tab is opened and
// scrolled to the top, at the fixed 1920x1080 viewport; then the page must settle (garbage collected,
// the same element count 3 times in a row, 500 ms apart, within 20 s). If any of that fails, the
// measurement fails, and that is a violation: the check never passes without a valid comparison.
const uiRefs = {};
let uiStepRunning = Promise.resolve();
const metricsNow = async () => Object.fromEntries(((await cdp('Performance.getMetrics')).result?.metrics ?? []).map((x) => [x.name, x.value]));
async function uiReference(label) {
  const ref = { label, t: elapsed(), ok: false };
  try {
    await uiStepRunning; // the dashboard action already under way finishes first
    const closed = await js(`(() => {
      const modal = document.querySelector('#modal');
      if (modal && !modal.hidden) {
        const cancel = [...document.querySelectorAll('#modal-box .modal-actions button')].find((b) => b.classList.contains('ghost'));
        if (!cancel) return 'a dialog without a Cancel button was open';
        cancel.click();
      }
      const panel = document.querySelector('#panel');
      if (panel && !panel.hidden) document.querySelector('#panel-close')?.click();
      document.querySelector('#tabs [data-tab="overview"]')?.click();
      window.scrollTo(0, 0);
      return 'ok';
    })()`);
    if (closed !== 'ok') throw new Error(closed ?? 'the dashboard did not answer');
    await sleep(1500);
    let last = -1;
    let same = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      await cdp('HeapProfiler.collectGarbage').catch(() => {});
      const m = await metricsNow();
      same = m.Nodes === last ? same + 1 : 0;
      last = m.Nodes;
      if (same >= 2) {
        ref.nodes = m.Nodes;
        ref.heapMB = +(m.JSHeapUsedSize / 1e6).toFixed(1);
        ref.listeners = m.JSEventListeners;
        break;
      }
      await sleep(500);
    }
    if (ref.nodes == null) throw new Error('the page did not settle within 20 s');
    ref.screen = await js(`({ overview: !document.querySelector('#overview').hidden, chat: !document.querySelector('#chat').hidden, panel: !document.querySelector('#panel').hidden, dialog: !document.querySelector('#modal').hidden, width: innerWidth, height: innerHeight, scrollY })`);
    const sc = ref.screen ?? {};
    if (!(sc.overview && !sc.chat && !sc.panel && !sc.dialog && sc.width === 1920 && sc.height === 1080 && sc.scrollY === 0)) throw new Error(`not the reference screen: ${JSON.stringify(sc)}`);
    const t = trader();
    ref.data = { open: Object.keys(t.book('practice')).length + Object.keys(t.book('live')).length, history: t.state.history.length, chatMessages: await js(`document.querySelectorAll('#chat .msg, #chat [class*="bubble"]').length`) };
    ref.ok = true;
  } catch (e) {
    ref.problem = e.message;
  }
  uiRefs[label] = ref;
  log('UI REFERENCE', JSON.stringify(ref));
  return ref;
}

/**
 * L21, after the final measurement (which stays on the Overview screen): on the Chat tab (the page
 * redraws the chat in the background only while it is shown, or when a message is added),
 * (1) the chat holds at most CHAT_MAX entries (+ the AI card and the "working" line), and
 * (2) the newest trade in the bot's history appears in the chat within 10 s (with a full chat too).
 */
async function chatChecks() {
  const out = {};
  try {
    // Option A: on the Overview screen (where the final measurement was taken) nothing is built.
    out.builtWhileClosed = await js(`document.querySelectorAll('#inner > *').length`);
    if (out.builtWhileClosed !== 0) violate('screen leak', `${out.builtWhileClosed} chat entries were built while the chat was closed`);
    const opened = await js(`(() => { const b = document.querySelector('#tabs [data-tab="chat"]'); if (!b) return 'no Chat tab'; b.click(); return 'ok'; })()`);
    if (opened !== 'ok') throw new Error(opened ?? 'the dashboard did not answer');
    const newest = [...trader().state.history].sort((a, b) => b.t - a.t)[0];
    out.newest = newest ? `${newest.side} ${newest.symbol ?? newest.mint}` : null;
    if (newest?.mint) {
      out.newestShown = false;
      for (let i = 0; i < 20 && !out.newestShown; i++) {
        out.newestShown = await js(`!document.querySelector('#chat').hidden && document.querySelectorAll('#inner a[href$="/${newest.mint}"]').length > 0`);
        if (!out.newestShown) await sleep(500);
      }
      if (!out.newestShown) violate('screen', `the newest trade (${out.newest}) did not appear in the chat within 10 s`);
    }
    out.transcript = await js(`document.querySelectorAll('#inner > *').length`);
    if (!Number.isInteger(out.transcript)) violate('screen leak', 'the chat entries on the page could not be counted');
    else if (out.transcript > CHAT_MAX + 2) violate('screen leak', `the chat on the page holds ${out.transcript} entries (limit ${CHAT_MAX} + 2)`);
    // Live updates while Chat is open: a new copied trade appears without reopening the tab.
    await freeBot('practice');
    const { sig, mint } = cleanBuy(cleanTraders()[0], 'chat live update');
    await waitFor(() => buyEntry(sig), { what: 'the copied buy for the live-update check', timeoutMs: 15_000 });
    out.liveUpdate = false;
    for (let i = 0; i < 20 && !out.liveUpdate; i++) {
      out.liveUpdate = await js(`!document.querySelector('#chat').hidden && document.querySelectorAll('#inner a[href$="/${mint}"]').length > 0`);
      if (!out.liveUpdate) await sleep(500);
    }
    if (!out.liveUpdate) violate('screen', 'a trade copied while the Chat tab was open did not appear in it within 10 s');
    out.transcriptAfter = await js(`document.querySelectorAll('#inner > *').length`);
    if (out.transcriptAfter > CHAT_MAX + 2) violate('screen leak', `the chat on the page holds ${out.transcriptAfter} entries (limit ${CHAT_MAX} + 2)`);
    release();
  } catch (e) {
    violate('screen', `chat check failed: ${e.message}`);
  }
  log('L21 CHAT CHECK', JSON.stringify(out));
}

async function uiSample() {
  const r = await cdp('Performance.getMetrics');
  const m = Object.fromEntries((r.result?.metrics ?? []).map((x) => [x.name, x.value]));
  const top = await js(`document.querySelector('#top-status')?.innerText ?? ''`);
  uiMetrics.push({ t: elapsed(), heapMB: +(m.JSHeapUsedSize / 1e6).toFixed(1), nodes: m.Nodes, listeners: m.JSEventListeners, top: String(top).replace(/\s+/g, ' ').slice(0, 80) });
}

// ------------------------------------------------------------------ run
await copyCheck('start', 'practice');
startPhase('defaults');
log(`running for ${MINUTES} minutes`);
const end = T0 + MINUTES * 60_000;
let k = 0;
const ruleTimer = setInterval(checkRules, 1000);
const diskTimer = setInterval(checkDisk, 10_000);
const loops = [];
loops.push((async () => {
  while (Date.now() < end) {
    if (!hold) await traderStep();
    await sleep(80 + Math.random() * 220);
  }
})());
loops.push((async () => {
  while (Date.now() < end) {
    if (!hold && !userHold) await telegramStep().catch((e) => log('tg step', e.message));
    await sleep(1500 + Math.random() * 2500);
  }
})());
loops.push((async () => {
  while (Date.now() < end) {
    k++;
    await stateStep();
    if (!hold && !userHold) await appStep(k);
    await sleep(1000);
  }
})());
loops.push((async () => {
  let n = 0;
  while (Date.now() < end) {
    if (!hold && !userHold) {
      uiStepRunning = uiStep().catch(() => {});
      await uiStepRunning;
    }
    if (++n % 24 === 0) await uiSample().catch(() => {});
    await sleep(2500);
  }
})());
loops.push((async () => {
  for (const [when, fn] of schedule) {
    while (Date.now() < when) await sleep(500);
    try {
      await fn();
    } catch (e) {
      violate('phase', `${phase.name}: ${e.message}`);
    }
  }
})());
loops.push((async () => {
  const shots = [2, 6, 9.6, 12, 15, 16.5, 19.5].map(at);
  for (const [i, when] of shots.entries()) {
    while (Date.now() < when) await sleep(500);
    await js(`document.querySelector('#tabs [data-tab="overview"]').click()`);
    await sleep(1200);
    await shot(`shot${i + 1}`);
  }
})());
loops.push((async () => {
  while (Date.now() < end) {
    heap.push(+(process.memoryUsage().heapUsed / 1e6).toFixed(1));
    const t = app.ctx.bot?.trader;
    if (t) {
      const m = t.mode;
      const st = t.state.stats[m];
      log(`progress · phase "${phase.name}" · ${m} · open ${t.positionsList(m).length} · buys ${st.buys} sells ${st.sells} skipped ${st.skipped} · paused wallets ${Object.values(t.state.wallets).filter((w) => w.paused).map((w) => w.name).join(',') || '-'} · telegram ${world.sent.length} · violations ${violations.length}`);
    }
    await sleep(60_000);
  }
})());
await Promise.all(loops);

// ------------------------------------------------------------------ wrap up and final checks
startPhase('end');
// (the old "some buys in every phase" checks were replaced by the deterministic copy and pause checks,
//  and by full accounting of every generated buy below)
const liveBuys = app.ctx.bot.trader.state.stats.live.buys;
if (liveBuys !== 0) violate('live', `${liveBuys} live buys recorded (the bot must stay in practice)`);
log('trading stopped; letting the bot settle');
await sleep(8000);
clearInterval(ruleTimer);
clearInterval(diskTimer);
clearInterval(priceTimer);
clearInterval(lagTimer);
checkRules();
await uiSample().catch(() => {});
hold = true;
await uiReference('end');
await shot('final');
await chatChecks();
const t = trader();
if (t.inFlight.size) violate('stuck', `${t.inFlight.size} trades still in flight at the end`);
for (const m of ['practice', 'live']) {
  const st = t.state.stats[m];
  const scores = Object.values(t.state.walletStats[m] ?? {});
  const sum = (key) => scores.reduce((s, x) => s + (x[key] ?? 0), 0);
  if (sum('buys') !== st.buys) violate('scorecards', `${m}: wallet buys ${sum('buys')} != total ${st.buys}`);
  if (sum('sells') !== st.sells) violate('scorecards', `${m}: wallet sells ${sum('sells')} != total ${st.sells}`);
  if (sum('wins') !== st.wins || sum('losses') !== st.losses) violate('scorecards', `${m}: wins/losses don't add up`);
  if (Math.abs(sum('realizedSol') - st.realizedSol) > 1e-6) violate('scorecards', `${m}: profit doesn't add up (${sum('realizedSol')} vs ${st.realizedSol})`);
}
// live positions must match what the fake chain says the bot holds
for (const p of t.positionsList('live')) {
  const onChain = bal(`${botAddress}:${p.mint}`);
  if (onChain !== BigInt(p.amount)) violate('live', `position ${p.mint.slice(0, 6)}: bot thinks ${p.amount}, chain has ${onChain}`);
}
// ---- timing per phase (Stage F). Warnings are reported, not counted as failures: a busy machine
// alone can cause them.
const q = (xs, f) => {
  const a = xs.slice().sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : null;
};
const timingByPhase = [];
for (const name of [...new Set(timing.api.map((x) => x.phase).concat(timing.lag.map((x) => x.phase)))]) {
  const api = timing.api.filter((x) => x.phase === name).map((x) => x.ms);
  const lag = timing.lag.filter((x) => x.phase === name).map((x) => x.ms);
  timingByPhase.push({ phase: name, dashboard: { replies: api.length, median: q(api, 0.5), p95: q(api, 0.95), max: api.length ? Math.max(...api) : null }, eventLoop: { p95: q(lag, 0.95), max: lag.length ? Math.max(...lag) : null } });
}
const slowestReplies = timing.api
  .slice()
  .sort((a, b) => b.ms - a.ms)
  .slice(0, 5)
  .map((x) => ({ ms: x.ms, at: `${((x.t - T0) / 60000).toFixed(2)}m`, phase: x.phase }));
const timingWarnings = [];
for (const p of timingByPhase) {
  if ((p.dashboard.p95 ?? 0) > 100) timingWarnings.push(`dashboard slow (95%) ${p.dashboard.p95} ms in "${p.phase}"`);
  if ((p.eventLoop.max ?? 0) > 500) timingWarnings.push(`event loop delayed ${p.eventLoop.max} ms in "${p.phase}"`);
}
for (const p of timingByPhase) log('TIMING phase', JSON.stringify(p));
log('TIMING slowest dashboard replies', JSON.stringify(slowestReplies));
log('TIMING warnings', JSON.stringify(timingWarnings));
const lat = apiLat.slice().sort((a, b) => a - b);
const pct = (q) => lat[Math.floor(lat.length * q)] ?? null;
const uiFirst = uiRefs.start;
const uiLast = uiRefs.end;
if (!uiFirst?.ok || !uiLast?.ok) {
  violate('screen leak', `no valid reference measurement (start: ${uiFirst?.problem ?? (uiFirst ? 'ok' : 'not taken')}; end: ${uiLast?.problem ?? (uiLast ? 'ok' : 'not taken')})`);
} else {
  // Same thresholds as before, now on the same screen.
  if (uiLast.nodes > Math.max(3000, uiFirst.nodes * 2.5)) violate('screen leak', `page grew from ${uiFirst.nodes} to ${uiLast.nodes} elements (same screen)`);
  if (uiLast.heapMB - uiFirst.heapMB > 60) violate('screen leak', `page memory grew ${uiFirst.heapMB} → ${uiLast.heapMB} MB (same screen)`);
}
if (heap.length > 3 && heap[heap.length - 1] - heap[1] > 150) violate('memory', `bot memory grew ${heap[1]} → ${heap[heap.length - 1]} MB`);
const kinds = {};
for (const m of world.sent) {
  const key = (m.text.split('\n')[0] || '').replace(/<[^>]+>/g, '').replace(/[A-Za-z0-9]{30,}/g, '…').slice(0, 55);
  kinds[key] = (kinds[key] ?? 0) + 1;
}
const report = {
  minutes: MINUTES,
  phasesOk: { restartKeptEverything: phase.restartOk, liveSalesBlocked: phase.liveExitsOk ?? false, liveBuyAttempts, panicSellEmptied: phase.panicOk },
  traderActivity: counts,
  telegramUser: tgCounts,
  browserActions: Object.values(uiCounts).reduce((a, b) => a + b, 0),
  practice: t.state.stats.practice,
  live: t.state.stats.live,
  liveChain: { ...stats, botSolLeft: +(world.lamports / SOL).toFixed(3) },
  pausedWallets: Object.values(t.state.wallets).filter((w) => w.paused).map((w) => w.name),
  ladderSells: ladderSells.size,
  trips: tripCounts,
  botVsTrader: { practice: vsSummary(t.state.trips?.practice ?? []), live: vsSummary(t.state.trips?.live ?? []) },
  tripTags: Object.fromEntries(['practice', 'live'].map((m) => [m, (t.state.trips?.[m] ?? []).reduce((o, x) => { const v = vsTripView(x); o[v.tag] = (o[v.tag] ?? 0) + 1; o[v.verdictKind] = (o[v.verdictKind] ?? 0) + 1; return o; }, {})])),
  telegramMessages: world.sent.length,
  telegramBusiestMinute: Math.max(...tgPerMinute.values()),
  apiStateMs: { median: pct(0.5), p95: pct(0.95), max: lat[lat.length - 1] },
  eventLoopMaxLagMs: maxLag,
  timing: { byPhase: timingByPhase, slowestDashboardReplies: slowestReplies, warnings: timingWarnings },
  botHeapMB: { start: heap[1] ?? heap[0], end: heap[heap.length - 1] },
  screen: { method: 'same screen: Overview, no panel or dialog, top, 1920x1080, traffic held, settled + garbage collected', first: uiFirst, last: uiLast, scriptErrors: uiErrors.length, samples: uiMetrics },
  buysPerPhase: phaseBuys.map(({ name, from, buys }) => ({ name, from, buys })),
  botHeapTrendMB: heap,
  stateFileChecks: diskChecks,
  violations,
  topTelegramMessages: Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 15),
};
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
const trapCaught = trapped.trap.caught.map((c) => `${c.kind} ${c.target}`);
log('chrome trap caught (all refused, none left the computer)', JSON.stringify({ count: trapCaught.length, requests: [...new Set(trapCaught)] }));
clearInterval(diagPoll);
await sleep(1500);
// ---- accounting: every generated buy, every received buy
const acct = { generated: 0, received: 0, decisionRecorded: 0, decisionDerivedFromState: 0, copied: 0, rejected: 0, dataUnavailable: 0, deliberateGaps: {}, problems: [] };
for (const b of diag.buys.values()) {
  acct.generated++;
  const [cat, why] = classify(b);
  if (b.decoded) acct.received++;
  if (cat === 'copied') acct.copied++;
  else if (cat === 'rejected by a rule') acct.rejected++;
  else if (cat === 'data unavailable') acct.dataUnavailable++;
  else if (cat === 'monitoring') {
    const w = gapWindows.find((g) => b.genAt >= g.from - 1000 && b.genAt <= (g.to ?? Date.now()) + 3000);
    if (w) acct.deliberateGaps[w.kind] = (acct.deliberateGaps[w.kind] ?? 0) + 1;
    else acct.problems.push(`monitoring gap outside any deliberate outage: ${b.sig} at ${((b.genAt - T0) / 60000).toFixed(2)}m (${why})`);
  } else acct.problems.push(`${cat}: ${b.sig} at ${((b.genAt - T0) / 60000).toFixed(2)}m (${why})`);
  if (b.decoded && cat !== 'monitoring') {
    if (/^max open positions|^daily (loss|spending) limit/.test(why)) acct.decisionDerivedFromState++;
    else acct.decisionRecorded++;
  }
}
if (acct.problems.length) violate('accounting', `${acct.problems.length} buys not accounted for: ${acct.problems.slice(0, 5).join(' | ')}`);
log('ACCOUNTING', JSON.stringify({ ...acct, problems: acct.problems.slice(0, 10) }));
for (const c of checks) log('CHECK RESULT', JSON.stringify(c));
const phaseList = phaseBuys.map((p, i) => ({ name: p.name, fromMs: p.fromMs, toMs: phaseBuys[i + 1]?.fromMs ?? Date.now(), snapAtStart: p.snapAtStart }));
const perPhase = {};
for (const b of diag.buys.values()) {
  const ph = phaseList.find((p) => b.genAt >= p.fromMs && b.genAt < p.toMs)?.name ?? 'before phases';
  const [cat, why] = classify(b);
  const P = (perPhase[ph] ??= { generated: 0, notified: 0, decoded: 0, categories: {}, reasons: {} });
  P.generated++;
  if (b.notified) P.notified++;
  if (b.decoded) P.decoded++;
  P.categories[cat] = (P.categories[cat] ?? 0) + 1;
  P.reasons[why] = (P.reasons[why] ?? 0) + 1;
}
const trapByPhase = {};
for (const c of trapped.trap.caught) {
  const ph = phaseList.find((p) => c.at >= p.fromMs && c.at < p.toMs)?.name ?? 'before phases';
  trapByPhase[ph] = (trapByPhase[ph] ?? 0) + 1;
}
const diagReport = { minutes: MINUTES, pauseLog: diag.pauseLog ?? [], notifyFailures: diag.notifyFail, phases: phaseList.map((p) => ({ name: p.name, from: ((p.fromMs - T0) / 60000).toFixed(2), to: ((p.toMs - T0) / 60000).toFixed(2), seconds: Math.round((p.toMs - p.fromMs) / 1000), snapAtStart: p.snapAtStart, buys: perPhase[p.name] ?? null, trapCaught: trapByPhase[p.name] ?? 0 })), browserNetwork: { ...net, localBadList: net.localBadList.slice(0, 20), localFailedList: net.localFailedList.slice(0, 20) }, trapCaughtTotal: trapped.trap.caught.length, trapHosts: [...new Set(trapped.trap.caught.map((c) => c.target))] };
fs.writeFileSync(path.join(OUT, 'diag.json'), JSON.stringify(diagReport, null, 1));
for (const p of diagReport.phases) log('DIAG phase', JSON.stringify({ name: p.name, from: p.from, seconds: p.seconds, start: p.snapAtStart, buys: p.buys, trapCaught: p.trapCaught }));
for (const l of diag.pauseLog ?? []) log('DIAG pause', l);
log('DIAG browser network', JSON.stringify({ localOk: net.localOk, localBad: net.localBad, localFailed: net.localFailed, localFailedList: net.localFailedList.slice(0, 5), outside: net.outside.length, outsideFailed: net.outsideFailed.slice(0, 5) }));
// Mandatory rule 4: the run fails if the guard recorded any outside connection or real key read.
const guardHits = fs.existsSync(GUARD_LOG)
  ? fs.readFileSync(GUARD_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.pid === process.pid && r.kind !== 'summary')
  : [];
for (const g of guardHits) violate('guard', `${g.kind} ${g.host ?? g.path ?? ''}${g.port ? ':' + g.port : ''}`);
log('DONE', JSON.stringify({ violations: violations.length, guardHits: guardHits.length, results: OUT }));
ws.close();
chrome.kill();
await app.stop();
world.close();
process.exit(violations.length ? 1 : 0);
