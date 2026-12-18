// v4.9.5 first-entry rule with a win cap (asked for wallet6 on 18 Dec 2026): copy a wallet only on its
// first buy of a coin, never buy that coin again, and stop copying the wallet after N wins (1 or 2)
// until you turn it back on. The v4.9.0 rug shield stays on for every other trader. Through the copy
// engine (CopyTrader with fake Jupiter and RPC, practice mode), Telegram commands and the app's view.
// Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CopyTrader } from '../src/trader.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { SETTINGS, parseSetting, ROOT } from '../src/config.js';
import { Commands } from '../src/commands.js';
import { createApp } from '../src/app.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { TOOL_DEFINITIONS, createToolbox } from '../src/assistant-tools.js';
import { encode } from '../src/base58.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { makeTx, tb, randomAddress, tmpStore, tmpDir, waitFor, FakeJupiter, FakeRpc, quietLog } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const T0 = Date.parse('2026-12-18T12:00:00Z');

function wallet() {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
}

/** The trader pays 1 SOL for 1,000,000 raw tokens (1000 lamports each); optionally a wash seller, or a bag held before. */
function buyTx(trader, mint, { washSeller = null, held = 0 } = {}) {
  const keys = [trader, randomAddress(), randomAddress(), ...(washSeller ? [washSeller] : [])];
  const preTok = held ? [tb(2, mint, trader, held)] : [];
  const postTok = [tb(2, mint, trader, held + 1_000_000)];
  if (washSeller) {
    preTok.push(tb(3, mint, washSeller, 5_000_000));
    postTok.push(tb(3, mint, washSeller, 4_000_000));
  }
  const n = keys.length;
  return makeTx({ keys, pre: [10 * SOL, 50 * SOL, 0, ...Array(n - 3).fill(SOL)], post: [10 * SOL - SOL - 5000 - RENT, 50 * SOL + SOL, RENT, ...Array(n - 3).fill(SOL)], preTok, postTok });
}
function sellTx(trader, mint) {
  return makeTx({ keys: [trader, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, RENT], post: [10 * SOL + SOL / 2, 50 * SOL - SOL / 2 - 5000, RENT], preTok: [tb(2, mint, trader, 1_000_000)], postTok: [tb(2, mint, trader, 0)] });
}

async function setup(extra = {}) {
  let clock = T0;
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const alerts = [];
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 15, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: 0, ...extra };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async (t) => alerts.push(t), log: quietLog, defaults, now: () => clock });
  const A = wallet(); // plays wallet6: every buy is a wash trade
  const B = wallet(); // a normal trader
  await trader.addWallet(A, 'wallet6');
  await trader.addWallet(B, 'bravo');
  let n = 0;
  const coin = () => {
    const m = randomAddress();
    jupiter.prices[m] = 1000;
    return m;
  };
  const buy = async (who, mint, opts = who === A ? { washSeller: wallet() } : {}) => trader.processTx(buyTx(who, mint, opts), `b${++n}`, [who], clock);
  const sell = async (who, mint) => trader.processTx(sellTx(who, mint), `s${++n}`, [who], clock);
  const skips = (kind) => trader.state.skips.filter((k) => k.kind === kind);
  const buysOf = (mint) => trader.state.history.filter((h) => h.side === 'buy' && h.mint === mint).length;
  return { trader, jupiter, rpc, alerts, A, B, coin, buy, sell, skips, buysOf, tick: (ms) => (clock += ms), now: () => clock };
}

function commands(trader) {
  const sent = [];
  const tg = { send: async (text) => sent.push(text), edit: async () => {}, editButtons: async () => {} };
  return { cmd: new Commands({ trader, tg, keypair: null, rpc: null, stream: null, log: quietLog }), sent };
}

test('FE1 the first buy of a coin by a first-entry wallet is copied even though it is a wash trade; the same buy by another trader is still blocked by the rug shield', async () => {
  const { trader, A, B, coin, buy, skips, alerts } = await setup();
  trader.setFirstEntry(A, true);
  const m = coin();
  await buy(A, m);
  const pos = trader.book()[m];
  assert.ok(pos, "wallet6's first entry is copied");
  assert.equal(pos.firstEntry, true);
  assert.match(pos.safety.rug.checks.rule, /^first entry: the wash and top-up checks are not used for this wallet$/);
  assert.match(pos.safety.rug.checks.wash, /100% sold by 1 other wallet/, 'still recorded, for information');
  assert.ok(alerts.some((a) => /🥇 First-entry rule: wallet6's first buy of this coin\. I won't buy this coin again\. Wins so far: 0 of 2\./.test(a)));

  const other = coin();
  await buy(B, other, { washSeller: wallet() });
  assert.equal(trader.book()[other], undefined, 'another trader stays under the wash check');
  assert.equal(skips('rug-wash').length, 1);
  assert.equal(trader.mode, 'practice');
  assert.equal(LIVE_LOCK, true);
});

test('FE2 a coin is never bought again: not on the wallet\'s later buys, not after we sold, not when it re-enters, and not from another trader', async () => {
  const { trader, jupiter, A, B, coin, buy, sell, skips, buysOf } = await setup();
  trader.setFirstEntry(A, true);
  const m = coin();
  await buy(A, m);
  await buy(A, m, { washSeller: wallet(), held: 1_000_000 }); // its next staged buy, 55 minutes later
  assert.equal(buysOf(m), 1);
  jupiter.prices[m] = 1100;
  await sell(A, m);
  assert.equal(trader.book()[m], undefined, 'the copied sell closed it');
  await buy(A, m); // it re-enters with nothing held: still not copied
  await buy(A, m, { washSeller: wallet(), held: 1_000_000 });
  assert.equal(buysOf(m), 1, 'bought exactly once');
  assert.equal(skips('first-entry').length, 0, 'its repeat buys are not listed as skips (they would flood the chat)');

  await buy(B, m); // a clean buy of the same coin by a normal trader
  assert.equal(trader.book()[m], undefined);
  assert.equal(buysOf(m), 1);
  const k = skips('first-entry-done')[0];
  assert.ok(k, 'the other trader\'s buy is listed with its reason');
  assert.match(k.reason, /^🥇 first-entry rule: this coin was bought once from wallet6 and is never bought again$/);
  assert.deepEqual(trader.state.wallets[A].feBought, [m]);
  assert.equal(CopyTrader.skipGroup(k.reason), 'first-entry rule', 'its own group in the evening summary');
});

test('FE3 only the first entry counts: a buy on a coin it already held (bot started late), a first entry skipped for another reason, and an unreadable buy are not copied', async () => {
  const { trader, jupiter, A, coin, buy, sell, skips, buysOf, now } = await setup();
  trader.setFirstEntry(A, true);
  const late = coin();
  await buy(A, late, { washSeller: wallet(), held: 3_000_000 }); // its first buy happened while the bot was off
  assert.equal(buysOf(late), 0);
  assert.ok(trader.state.wallets[A].feSeen.includes(late));

  const [c1, c2, c3, c4] = [coin(), coin(), coin(), coin()];
  for (const c of [c1, c2, c3]) await buy(A, c);
  await buy(A, c4); // 4th open coin from one trader: the per-trader limit (rug shield) skips it
  assert.equal(skips('rug-exposure').length, 1, 'the per-trader limit still applies to this wallet');
  jupiter.prices[c1] = 1100;
  await sell(A, c1);
  await buy(A, c4, { washSeller: wallet(), held: 1_000_000 }); // room again, but this is not its first entry
  assert.equal(buysOf(c4), 0);

  const blind = coin();
  await trader.copyBuy(A, { side: 'buy', mint: blind, amount: 1_000_000n, sizeSol: 1, traderRead: null, tradeAt: now() }, 'sigUnreadable', now());
  assert.equal(buysOf(blind), 0);
  assert.match(skips('first-entry-unreadable')[0].reason, /^🥇 first-entry rule: I couldn't read wallet6's buy, so I can't tell whether it is its first entry$/);
});

test('FE4 after 2 closed wins the wallet is stopped: told in Telegram and in the app chat; a loss does not count; its open coins are still sold; new coins are not bought', async () => {
  const { trader, jupiter, alerts, A, coin, buy, sell, buysOf } = await setup();
  trader.setFirstEntry(A, true);
  const [m1, m2, m3] = [coin(), coin(), coin()];
  for (const m of [m1, m2, m3]) await buy(A, m);
  jupiter.prices[m1] = 1500;
  await sell(A, m1); // win 1
  assert.equal(trader.state.wallets[A].feWins, 1);
  jupiter.prices[m2] = 800;
  await sell(A, m2); // a loss: not counted
  assert.equal(trader.state.wallets[A].feWins, 1);
  assert.ok(!trader.state.wallets[A].paused);
  const m4 = coin();
  await buy(A, m4); // still copying: open while the cap is reached
  assert.equal(buysOf(m4), 1);
  jupiter.prices[m3] = 1200;
  await sell(A, m3); // win 2: the cap
  const w = trader.state.wallets[A];
  assert.equal(w.feWins, 2);
  assert.equal(w.paused, true);
  assert.equal(w.pausedWhy, 'wincap');
  assert.equal(alerts.filter((a) => /🏁 <b>First-entry rule: stopped copying wallet6<\/b>/.test(a)).length, 1);
  assert.ok(alerts.some((a) => /It won 2 trades/.test(a) && /<code>\/resume wallet6<\/code>/.test(a) && /Its 1 open coin is still sold as usual/.test(a)));
  const note = trader.state.notices.at(-1);
  assert.equal(note.kind, 'wincap');
  assert.equal(note.t, trader.now());
  assert.match(note.text, /^🏁 Stopped copying wallet6: it won 2 trades under the first-entry rule\. Type \/resume wallet6 to copy it again\.$/);

  const m5 = coin();
  await buy(A, m5);
  assert.equal(buysOf(m5), 0, 'stopped: its new first entries are not copied');
  jupiter.prices[m4] = 1300;
  await sell(A, m4);
  assert.equal(trader.book()[m4], undefined, 'its open coin is still sold when it sells');
  assert.equal(trader.state.wallets[A].feWins, 3, 'wins keep counting while stopped');
  assert.equal(alerts.filter((a) => /First-entry rule: stopped copying/.test(a)).length, 1, 'told once');
});

test('FE5 /resume turns it back on and the win count starts again; the wallet is then copied on its next first entry', async () => {
  const { trader, jupiter, A, coin, buy, sell, buysOf } = await setup({ firstEntryWinCap: 1 });
  trader.setFirstEntry(A, true);
  const m1 = coin();
  await buy(A, m1);
  jupiter.prices[m1] = 1500;
  await sell(A, m1);
  assert.equal(trader.state.wallets[A].pausedWhy, 'wincap', 'one win is enough with the setting at 1');
  const { cmd, sent } = commands(trader);
  await cmd.handle('resume', ['wallet6']);
  assert.match(sent.at(-1), /^▶️ Copying <b>wallet6<\/b>'s buys again\. First-entry rule: the win count starts again \(0 of 1\)\.$/);
  const w = trader.state.wallets[A];
  assert.equal(w.paused, undefined);
  assert.equal(w.feWins, undefined);
  assert.equal(w.firstEntry, true, 'the rule stays on');
  const m2 = coin();
  await buy(A, m2);
  assert.equal(buysOf(m2), 1);
  await buy(A, m1); // still never again
  assert.equal(buysOf(m1), 1);
});

test('FE6 the win cap is a setting, 1 or 2 (default 2)', () => {
  assert.equal(RUG_DEFAULTS.firstEntryWinCap, 2);
  assert.equal(SETTINGS.wincap.key, 'firstEntryWinCap');
  assert.equal(SETTINGS.wincap.group, 'rug');
  assert.deepEqual(parseSetting('wincap', '1'), { key: 'firstEntryWinCap', value: 1, def: SETTINGS.wincap });
  assert.equal(parseSetting('wincap', '2').value, 2);
  for (const bad of ['0', '3', '1.5']) assert.ok(parseSetting('wincap', bad).error, `${bad} refused`);
});

test('FE7 wins of a wallet without the rule never stop it, and turning the rule off stops the counting', async () => {
  const { trader, jupiter, A, B, coin, buy, sell } = await setup({ firstEntryWinCap: 1 });
  const b1 = coin();
  await buy(B, b1);
  jupiter.prices[b1] = 1500;
  await sell(B, b1);
  assert.ok(!trader.state.wallets[B].paused);
  trader.setFirstEntry(A, true);
  const a1 = coin();
  await buy(A, a1);
  trader.setFirstEntry(A, false);
  jupiter.prices[a1] = 1500;
  await sell(A, a1);
  assert.ok(!trader.state.wallets[A].paused);
  assert.equal(trader.state.wallets[A].firstEntry, undefined);
  const a2 = coin();
  await buy(A, a2); // rule off: the rug shield's wash check applies to it again
  assert.equal(trader.book()[a2], undefined);
});

test('FE8 the crash exit and the circuit breaker still protect a first-entry wallet', async () => {
  const { trader, jupiter, A, coin, buy } = await setup();
  trader.setFirstEntry(A, true);
  const [m1, m2] = [coin(), coin()];
  await buy(A, m1);
  await buy(A, m2);
  await trader.checkExits();
  jupiter.prices[m1] = 30; // the pool is pulled: -97%
  await trader.checkExits();
  assert.equal(trader.book()[m1], undefined);
  assert.equal(trader.book()[m2], undefined, 'its other coin is sold too');
  assert.equal(trader.state.wallets[A].pausedWhy, 'rug');
  assert.equal(trader.state.wallets[A].feWins ?? 0, 0);
});

test('FE9 Telegram: /firstentry turns the rule on and off; /wallets shows it, the wins and why a wallet is paused', async () => {
  const { trader, jupiter, A, coin, buy, sell } = await setup({ firstEntryWinCap: 1 });
  const { cmd, sent } = commands(trader);
  await cmd.handle('firstentry', ['wallet6']);
  assert.equal(trader.state.wallets[A].firstEntry, true);
  assert.match(sent.at(-1), /^🥇 <b>wallet6<\/b>: first-entry rule on\. I copy only its first buy of each coin, never buy that coin again, and stop copying it after 1 win\./);
  assert.match(cmd.walletsView().text, /wallet6<\/b>.*🥇 first entry only · wins 0\/1/s);
  const m = coin();
  await buy(A, m);
  jupiter.prices[m] = 1500;
  await sell(A, m);
  const v = cmd.walletsView();
  assert.match(v.text, /⏸ <b>paused<\/b> \(won 1 under the first-entry rule\)/);
  assert.ok(v.markup.inline_keyboard.flat().some((b) => b.callback_data === `wr!:${A}`), 'a button to copy it again');
  await cmd.handle('firstentry', ['wallet6', 'off']);
  assert.equal(trader.state.wallets[A].firstEntry, undefined);
  assert.match(sent.at(-1), /^<b>wallet6<\/b>: first-entry rule off\. The rug shield checks its buys like everyone else's\.$/);
  await cmd.handle('firstentry', []);
  assert.match(sent.at(-1), /^Usage: <code>\/firstentry NAME<\/code>/);
  await cmd.handle('firstentry', ['nobody']);
  assert.match(sent.at(-1), /^❌ No wallet called "nobody"/);
  assert.equal(cmd.isRerunnable('firstentry'), true, 'safe to run again after a restart (same result)');
  assert.equal(cmd.groupOf({ cmd: 'firstentry', args: ['wallet6', 'off'] }), `wallet-firstentry:${A}`);
});

test("FE10 the app: the route turns the rule on, /api/state shows each wallet's rule, wins and the chat notice, and resume starts the count again", async () => {
  const world = await createFakeWorld({ token: '123456789:AAHfakeTokenFakeTokenFakeToken12', ownerId: 4242 });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  try {
    await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
    const t = app.ctx.bot.trader;
    const A = wallet();
    assert.equal((await call(`${app.url}api/wallets/add`, { address: A, name: 'wallet6' })).status, 200);
    const on = await call(`${app.url}api/wallets/first-entry`, { address: A, on: true });
    assert.deepEqual(on.json, { ok: true, on: true });
    assert.equal(t.state.wallets[A].firstEntry, true);
    assert.equal((await call(`${app.url}api/wallets/first-entry`, { address: wallet(), on: true })).status, 400, 'unknown wallet refused');
    t.state.wallets[A].feWins = 2;
    await t.maybeWinCap('practice', A); // as after its 2nd closed win
    const st = (await call(`${app.url}api/state`)).json;
    assert.equal(st.mode, 'practice');
    const w = st.wallets.find((x) => x.address === A);
    assert.deepEqual({ firstEntry: w.firstEntry, feWins: w.feWins, winCap: w.winCap, paused: w.paused, pausedWhy: w.pausedWhy }, { firstEntry: true, feWins: 2, winCap: 2, paused: true, pausedWhy: 'wincap' });
    assert.equal(st.notices.at(-1).kind, 'wincap');
    assert.match(st.notices.at(-1).text, /Type \/resume wallet6 to copy it again/);
    assert.deepEqual(st.rug.firstEntry, [{ address: A, name: 'wallet6', wins: 2, cap: 2, stopped: true }]);
    assert.equal((await call(`${app.url}api/wallets/resume`, { address: A })).status, 200);
    const w2 = (await call(`${app.url}api/state`)).json.wallets.find((x) => x.address === A);
    assert.deepEqual({ paused: w2.paused, feWins: w2.feWins, firstEntry: w2.firstEntry }, { paused: false, feWins: 0, firstEntry: true });
  } finally {
    await app.stop();
    world.close();
  }
  const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  assert.ok(UI.includes("api('/api/wallets/first-entry'"), 'the Wallets panel can turn the rule on and off');
  assert.match(UI, /\(S\.notices \?\? \[\]\)\.filter\(\(x\) => x\.t > lastNoticeSeen\)/, 'the chat shows each notice once');
  assert.match(UI, /if \(\/\^\\\/\(resume\|firstentry\)\\s\+\\S\/i\.test\(text\)\) return walletCommand\(text\);\n  if \(S\.ai\.on\) return sendChat\(text\);/, 'typing /resume NAME in the app chat works with or without the AI');
});

function call(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || 'null') }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('FE11 the AI chat sees the rule and can turn it on (after your tap), but has no tool to turn a stopped wallet back on: you type /resume NAME', async () => {
  const names = TOOL_DEFINITIONS.map((d) => d.name);
  assert.ok(names.includes('set_first_entry'));
  assert.ok(!names.some((n) => /stop|emergency|resume/i.test(n)), 'the A10 rule: no stop or resume tool');
  const { trader, A } = await setup();
  const tools = createToolbox({ trader });
  const acts = [];
  const r1 = await tools.run('set_first_entry', { wallet: 'wallet6', on: true }, acts);
  assert.equal(r1.waiting_for_user_to_tap_approve, true);
  assert.equal(trader.state.wallets[A].firstEntry, undefined, 'nothing changed before the tap');
  assert.equal(acts[0].label, `Turn the first-entry rule on for wallet6 (${A})`);
  assert.equal((await tools.approve(acts[0].id)).ok, true);
  assert.equal(trader.state.wallets[A].firstEntry, true);
  trader.state.wallets[A].paused = true;
  trader.state.wallets[A].pausedWhy = 'wincap';
  trader.state.wallets[A].feWins = 2;
  const me = (await tools.run('list_wallets', {})).find((x) => x.name === 'wallet6');
  assert.deepEqual([me.first_entry_rule, me.paused_why, me.first_entry_wins, me.paused_for_losing], [true, 'wincap', { won: 2, stop_after: 2 }, false]);
  assert.match((await tools.run('resume_wallet', { wallet: 'wallet6' }, [])).error, /Unknown tool resume_wallet/);
  assert.equal(trader.state.wallets[A].paused, true);
});

test('FE12 the wash-trade hint counts the other logged trades right (138, not 136)', () => {
  assert.match(SETTINGS.wash.hint, /none of the other 138 logged trades did/);
  assert.doesNotMatch(SETTINGS.wash.hint, /136/);
});
