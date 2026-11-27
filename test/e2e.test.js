// Runs the whole bot against fake Helius (RPC + WebSocket), Jupiter and Telegram servers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startBot } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { waitFor, makeTx, tb, randomAddress, tmpDir, quietLog } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
import { createFakeWorld, USDC_MINT } from './fakeworld.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;

async function boot(world) {
  const config = loadConfig({ env: { ...world.env, DATA_DIR: tmpDir(), WALLET_FILE: path.join(tmpDir(), 'wallet.json') }, envFile: null });
  const bot = await startBot(config, { log: quietLog });
  await waitFor(() => world.lastSent(/Bot started/), { what: 'startup message' });
  return bot;
}

const fomoBuy = (trader, usdc, mint, relayer) =>
  makeTx({
    keys: [relayer, usdc, randomAddress()],
    pre: [3 * SOL, RENT, 0],
    post: [3 * SOL - 5000 - RENT, RENT, RENT],
    preTok: [tb(1, USDC_MINT, trader, 100_000_000)],
    postTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)],
  });

const fomoSell = (trader, usdc, mint, relayer) =>
  makeTx({
    keys: [relayer, usdc, randomAddress()],
    pre: [3 * SOL, RENT, RENT],
    post: [3 * SOL - 5000, RENT, RENT],
    preTok: [tb(1, USDC_MINT, trader, 50_000_000), tb(2, mint, trader, 1_000_000)],
    postTok: [tb(1, USDC_MINT, trader, 200_000_000), tb(2, mint, trader, 0)],
  });

test('end to end: /add a wallet, copy a Fomo-style buy and a sell, report results', async () => {
  const world = await createFakeWorld();
  const TRADER = randomAddress();
  const TRADER_USDC = randomAddress();
  const MINT = randomAddress();
  const RELAYER = randomAddress();
  world.usdcAccounts.set(TRADER, [TRADER_USDC]);
  const bot = await boot(world);
  const texts = () => world.sent.map((m) => m.text);
  try {
    assert.ok(world.lastSent(/Created a new bot wallet/));
    assert.ok(world.lastSent(/Bot started/).markup.keyboard, 'main keyboard is shown');
    assert.match(world.lastSent(/Bot started/).text, /🛡 Protections: no chasing over \+15% · scam filter on · trailing stop off · daily loss limit off/);

    world.say('hello', 999); // a stranger
    world.say('/add not-an-address');
    world.say(`/add ${TRADER} fomo king`);
    await waitFor(() => world.lastSent(/Now copying <b>fomo king<\/b>/), { what: '/add reply' });
    assert.ok(world.lastSent(/doesn't look like a Solana wallet/));
    assert.ok(!world.sent.some((m) => m.chatId === 999), 'strangers get no reply');
    assert.ok(world.lastSent(/also watching their USDC account/));
    await waitFor(() => [...world.subs.values()].includes(TRADER) && [...world.subs.values()].includes(TRADER_USDC), { what: 'subscriptions' });

    // Fomo-style buy: relayer signs, trader pays 50 USDC. Only the USDC account is "mentioned".
    world.txs.set('BUY1', fomoBuy(TRADER, TRADER_USDC, MINT, RELAYER));
    world.notifyLogs(TRADER_USDC, 'BUY1');
    await waitFor(() => world.lastSent(/Copied BUY/), { what: 'copied buy alert' });
    const buyAlert = world.lastSent(/Copied BUY/);
    assert.match(buyAlert.text, /fomo king/);
    assert.match(buyAlert.text, /\$FOMOTEST/);
    assert.match(buyAlert.text, /PRACTICE/);
    assert.equal(world.buttons(buyAlert)[0].text, '🔴 Sell now');

    // Same signature from the other subscription must not buy twice.
    world.notifyLogs(TRADER, 'BUY1');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(texts().filter((t) => /Copied BUY/.test(t)).length, 1);

    world.say('/positions');
    await waitFor(() => world.lastSent(/Open positions/), { what: '/positions' });
    assert.match(world.lastSent(/Open positions/).text, /FOMOTEST/);

    world.price = 300;
    world.txs.set('SELL1', fomoSell(TRADER, TRADER_USDC, MINT, RELAYER));
    world.notifyLogs(TRADER_USDC, 'SELL1');
    await waitFor(() => world.lastSent(/Copied SELL/), { what: 'copied sell alert' });
    assert.match(world.lastSent(/Copied SELL/).text, /\+0\.2000 SOL/);

    world.say('/pnl');
    await waitFor(() => world.lastSent(/Closed profit: <b>\+0\.2000 SOL/), { what: '/pnl' });

    world.say('/set buy 0.5');
    await waitFor(() => world.lastSent(/SOL spent per copied buy: <b>0.5<\/b>/), { what: '/set' });
    assert.equal(bot.trader.settings().buySol, 0.5);

    // R1.3 requirement change (approved): live mode is locked until R4 (it used to show "not enough SOL").
    world.say('/live');
    await waitFor(() => world.lastSent(/Live mode is locked/), { what: '/live: locked' });
    world.say('/live CONFIRM');
    await waitFor(() => world.lastSent(/Live mode stays off while the safety lock is active\. Nothing was changed\./), { what: '/live CONFIRM: refused' });
    assert.equal(bot.trader.mode, 'practice');

    // Reconnect: the server drops the socket, the bot must reconnect and resubscribe.
    const before = world.subs.size;
    world.ws.close();
    await waitFor(() => world.subs.size >= before + 2, { timeoutMs: 8000, what: 'resubscribe after reconnect' });

    world.say('/remove fomo king');
    await waitFor(() => world.lastSent(/Stopped copying/), { what: '/remove' });
    assert.deepEqual(Object.keys(bot.store.data.wallets), []);
  } finally {
    await bot.stop();
    world.close();
  }
});

test('phone buttons: paste an address, copy it, sell from the alert, change settings, pause, go live', async () => {
  const world = await createFakeWorld();
  const TRADER = randomAddress();
  const TRADER_USDC = randomAddress();
  const MINT = randomAddress();
  const RELAYER = randomAddress();
  world.usdcAccounts.set(TRADER, [TRADER_USDC]);
  const bot = await boot(world);
  try {
    // Paste an address → "Copy this wallet?" with a button.
    world.say(TRADER);
    const ask = await waitFor(() => world.lastSent(/Copy this wallet\?/), { what: 'copy question' });
    const yes = world.buttons(ask).find((b) => /Yes, copy it/.test(b.text));
    assert.equal(yes.callback_data, `add:${TRADER}`);
    world.tap(yes.callback_data, ask.id);
    await waitFor(() => world.lastSent(/Now copying <b>wallet1<\/b>/), { what: 'added by button' });
    await waitFor(() => [...world.subs.values()].includes(TRADER_USDC), { what: 'subscribed' });

    // Keyboard button text works like a command.
    world.say('👛 Wallets');
    const wallets = await waitFor(() => world.lastSent(/Wallets you copy/), { what: 'wallets screen' });
    assert.ok(world.buttons(wallets).some((b) => b.callback_data === `rm?:${TRADER}`));

    // A copied buy, then "Sell now" → confirm → sold.
    world.txs.set('B', fomoBuy(TRADER, TRADER_USDC, MINT, RELAYER));
    world.notifyLogs(TRADER_USDC, 'B');
    const alert = await waitFor(() => world.lastSent(/Copied BUY/), { what: 'buy alert' });
    const sellNow = world.buttons(alert)[0].callback_data;
    assert.equal(sellNow, `s?:p:a:${MINT}`);
    world.tap(sellNow, alert.id);
    const confirm = await waitFor(() => world.edits.find((e) => e.messageId === alert.id && /Yes, sell/.test(JSON.stringify(e.markup))), { what: 'sell confirm' });
    const yesSell = confirm.markup.inline_keyboard[0][0].callback_data;
    // Stage C: a one-time confirmation bound to exactly this coin's address.
    assert.match(yesSell, /^sc!:[\w-]{8}$/);
    assert.deepEqual(bot.trader.state.telegram.confirms[yesSell.slice(4)].coins.map((c) => c.mint), [MINT]);
    world.tap(yesSell, alert.id);
    await waitFor(() => world.lastSent(/SOLD/), { what: 'sold alert' });
    assert.match(world.lastSent(/SOLD/).text, /you sold it from Telegram/);
    assert.equal(bot.trader.book()[MINT], undefined);

    // Settings: tap "Buy 0.25".
    world.say('⚙️ Settings');
    const settings = await waitFor(() => world.lastSent(/⚙️ Settings/), { what: 'settings screen' });
    const buy025 = world.buttons(settings).find((b) => b.callback_data === 'set:buy:0.25');
    assert.ok(buy025);
    world.tap(buy025.callback_data, settings.id);
    await waitFor(() => world.edits.some((e) => e.messageId === settings.id && /✓ Buy 0.25/.test(JSON.stringify(e.markup))), { what: 'settings updated' });
    assert.equal(bot.trader.settings().buySol, 0.25);

    // Status: pause, then try to go live without money.
    world.say('ℹ️ Status');
    const status = await waitFor(() => world.lastSent(/<b>Status<\/b>/), { what: 'status' });
    assert.match(status.text, /Alex Bot \d+\.\d+\.\d+/, 'status shows the version');
    world.tap('pause:1', status.id);
    await waitFor(() => bot.trader.state.paused === true, { what: 'paused' });
    // R1.3 requirement change (approved): the safety lock refuses live mode until R4, with or without
    // money in the wallet. It used to show "needs at least", then "Yes, use real money", and the
    // confirmed tap asked for live once. Now: the lock is shown, there is no "use real money" button,
    // and even a 💰 tap (e.g. from an old message) asks for nothing.
    world.tap('live?', status.id);
    await waitFor(() => world.edits.some((e) => e.messageId === status.id && /Live mode is locked/.test(e.text ?? '')), { what: 'live: locked' });
    world.lamports = 2 * SOL;
    world.tap('live?', status.id);
    await sleep(300);
    assert.ok(!world.edits.some((e) => /Yes, use real money/.test(JSON.stringify(e.markup))), 'no "use real money" button, even with money');
    const modeRequests = [];
    const realSetMode = bot.trader.setMode;
    bot.trader.setMode = (m) => (modeRequests.push(m), m === 'live' ? undefined : realSetMode.call(bot.trader, m));
    world.tap('live!', status.id);
    await waitFor(() => world.lastSent(/Live mode stays off while the safety lock is active\. Nothing was changed\./), { what: 'live tap refused' });
    assert.deepEqual(modeRequests, [], 'no switch was asked for');
    assert.ok(!world.lastSent(/Live mode is ON/));
    assert.equal(bot.trader.mode, 'practice', 'and the bot itself never left practice');
    bot.trader.setMode = realSetMode;

    // Remove the wallet with buttons.
    world.tap(`rm?:${TRADER}`, wallets.id);
    await waitFor(() => world.edits.some((e) => e.messageId === wallets.id && JSON.stringify(e.markup).includes(`rm!:${TRADER}`)), { what: 'remove confirm' });
    world.tap(`rm!:${TRADER}`, wallets.id);
    await waitFor(() => !bot.trader.state.wallets[TRADER], { what: 'removed' });

    // Taps from someone else are ignored.
    world.tap('pause:0', status.id, 999);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(bot.trader.state.paused, true);
  } finally {
    await bot.stop();
    world.close();
  }
});

test('end to end: the scam filter skips a freezable coin and says why in Telegram and the app', async () => {
  const world = await createFakeWorld();
  const TRADER = randomAddress();
  const TRADER_USDC = randomAddress();
  const BAD = randomAddress();
  const GOOD = randomAddress();
  const RELAYER = randomAddress();
  world.usdcAccounts.set(TRADER, [TRADER_USDC]);
  world.mints.set(BAD, { freezeAuthority: randomAddress() });
  const bot = await boot(world);
  try {
    world.say(`/add ${TRADER} niuniu`);
    await waitFor(() => world.lastSent(/Now copying <b>niuniu<\/b>/), { what: '/add reply' });
    await waitFor(() => [...world.subs.values()].includes(TRADER_USDC), { what: 'subscriptions' });

    world.txs.set('BAD1', fomoBuy(TRADER, TRADER_USDC, BAD, RELAYER));
    world.notifyLogs(TRADER_USDC, 'BAD1');
    await waitFor(() => world.lastSent(/Skipped/), { what: 'skip message' });
    const msg = world.lastSent(/Skipped/).text;
    assert.match(msg, /niuniu/);
    assert.match(msg, /can freeze your tokens/);
    assert.equal(bot.trader.book()[BAD], undefined);
    assert.equal(bot.trader.state.skips.at(-1).symbol, 'FOMOTEST');

    world.txs.set('GOOD1', fomoBuy(TRADER, TRADER_USDC, GOOD, RELAYER));
    world.notifyLogs(TRADER_USDC, 'GOOD1');
    await waitFor(() => world.lastSent(/Copied BUY/), { what: 'copied buy' });
    assert.ok(bot.trader.book()[GOOD]);
    assert.match(world.lastSent(/Copied BUY/).text, /price -60\.0% vs theirs \(cheaper\)/);
    assert.ok(world.rpcCalls.includes('getAccountInfo'));

    world.say('/pnl');
    await waitFor(() => world.lastSent(/Skipped on purpose: 1/), { what: '/pnl with skips' });
    assert.match(world.lastSent(/Last skipped buys/).text, /FOMOTEST: scam filter/);

    world.say('/today');
    await waitFor(() => world.lastSent(/<b>🌙 Today<\/b>/), { what: '/today' });
    assert.match(world.lastSent(/<b>🌙 Today<\/b>/).text, /Copied 1 buy and 0 sells · skipped 1 on purpose/);
    assert.match(world.lastSent(/<b>🌙 Today<\/b>/).text, /1× scam filter/);

    world.say('/size niuniu 0.2');
    await waitFor(() => world.lastSent(/niuniu<\/b>: 0\.2 SOL per copied buy/), { what: '/size reply' });
    world.say('/size nobody 0.2');
    await waitFor(() => world.lastSent(/Usage: <code>\/size NAME 0\.2/), { what: '/size usage' });

    world.say('/wallets');
    await waitFor(() => world.lastSent(/Wallets you copy/), { what: '/wallets' });
    assert.match(world.lastSent(/Wallets you copy/).text, /0\.2 SOL per buy/);
    assert.match(world.lastSent(/Wallets you copy/).text, /1 copied, none closed yet · 1 skipped/);
  } finally {
    await bot.stop();
    world.close();
  }
});

test('phone: /check grades a wallet, "Check it first" works, and a paused wallet can be resumed', async () => {
  const world = await createFakeWorld();
  const TRADER = randomAddress();
  const bot = await boot(world);
  try {
    // The wallet check reads the blockchain; here it returns a known result so the card is predictable.
    const real = bot.toolbox.run;
    bot.toolbox.run = async (name, input) => {
      if (name !== 'check_wallet') return real(name, input);
      const { gradeWallet } = await import('../src/assistant-tools.js');
      const r = { trades_found: 10, looked_back_hours: 24, hours_covered: 20, last_trade: new Date().toISOString(), average_buy_sol: 1, could_not_read: 0, round_trips_won: 1, round_trips_lost: 4, round_trips_total_sol: -0.8, round_trips: [{ result_pct: -50, hold_min: 1 }, { result_pct: -40, hold_min: 1 }, { result_pct: -30, hold_min: 1 }, { result_pct: -20, hold_min: 1 }, { result_pct: 10, hold_min: 1 }], already_copied: false };
      r.report_card = gradeWallet(r);
      return r;
    };
    world.say(`/check ${TRADER}`);
    const card = await waitFor(() => world.lastSent(/Report card/), { what: 'report card' });
    assert.match(card.text, /Grade <b>[DF]<\/b>: Not recommended to copy/);
    assert.match(card.text, /Won only 1 of 5 finished trades/);
    assert.ok(world.buttons(card).some((b) => b.callback_data === `add:${TRADER}`), 'offers to copy anyway');

    // Pasting an address offers "Check it first".
    world.say(TRADER);
    const ask = await waitFor(() => world.lastSent(/Copy this wallet\?/), { what: 'copy question' });
    const chk = world.buttons(ask).find((b) => /Check it first/.test(b.text));
    assert.equal(chk.callback_data, `chk:${TRADER}`);

    // A paused wallet shows in /wallets with a button to copy it again; /resume NAME works too.
    await bot.trader.addWallet(TRADER, 'loser');
    bot.trader.state.wallets[TRADER].paused = true;
    world.say('/wallets');
    const wl = await waitFor(() => world.lastSent(/⏸ <b>paused<\/b>/), { what: 'paused shown' });
    const again = world.buttons(wl).find((b) => b.callback_data === `wr!:${TRADER}`);
    assert.ok(again, 'copy-again button');
    world.tap(again.callback_data, wl.id);
    await waitFor(() => !bot.trader.state.wallets[TRADER].paused, { what: 'resumed by button' });
    bot.trader.state.wallets[TRADER].paused = true;
    world.say('/resume loser');
    await waitFor(() => world.lastSent(/Copying <b>loser<\/b>'s buys again/), { what: '/resume NAME' });
    world.say('/resume loser');
    await waitFor(() => world.lastSent(/<b>loser<\/b> isn't paused/), { what: '/resume NAME when not paused' });
    assert.equal(bot.trader.state.wallets[TRADER].paused, undefined);
    assert.equal(bot.trader.state.paused, false, 'the whole bot was not touched');

    // v4.7: /rename OLD NEW (the old name or the address), and the results show "bot vs trader".
    world.say('/rename loser sneaky one');
    await waitFor(() => world.lastSent(/<b>loser<\/b> is now called <b>sneaky one<\/b>/), { what: '/rename' });
    assert.equal(bot.trader.walletName(TRADER), 'sneaky one');
    world.say('/rename nobody x');
    await waitFor(() => world.lastSent(/Usage: <code>\/rename OLDNAME NEWNAME<\/code>/), { what: '/rename unknown wallet' });
    bot.trader.state.trips.practice.push({ mint: TRADER, symbol: 'CRIME', source: TRADER, closedAt: Date.now(), boughtSol: 0.1, pnlSol: -0.046, reason: 'stop-loss hit (-46.0%)', kind: 'auto', entryGapPct: 2, trader: { buyPrice: 1e-7, buyAmount: '1', soldAmount: '1000', soldSol: 0.00002, out: true } });
    world.say('/pnl');
    const pnl = await waitFor(() => world.lastSent(/🆚 Bot vs trader/), { what: 'bot vs trader in /pnl' });
    assert.match(pnl.text, /\$CRIME \(sneaky one, STOP\): you -46\.0% · them -80\.0% · selling early saved 34%/);
  } finally {
    await bot.stop();
    await world.close();
  }
});

test('phone: buttons tapped while the bot was off are not run when it starts (old commands neither)', async () => {
  const world = await createFakeWorld();
  // Before the bot starts: an old "/pause" typed 10 minutes ago, and a tap on an old button.
  world.updates.push({ update_id: world.nextUpdateId++, message: { message_id: 1, text: '/pause', date: Math.floor(Date.now() / 1000) - 600, from: { id: 4242, first_name: 'Alex' }, chat: { id: 4242, type: 'private' } } });
  world.tap('sa!:p', 1);
  const bot = await boot(world);
  try {
    await waitFor(() => world.lastSent(/While I was off, you tapped 1 button/), { what: 'skipped-taps notice' });
    assert.equal(bot.trader.state.paused, false, 'the old /pause was not run');
    // New commands still work right away.
    world.say('/pause');
    await waitFor(() => bot.trader.state.paused === true, { what: 'new /pause works' });
  } finally {
    await bot.stop();
    world.close();
  }
});
