// Stage C: a Telegram sale always sells the exact coin you were shown, by address, once.
// "/sell N" means #N on the last list the bot showed you and asks first; each "✅ Yes" button is
// bound to exact coin addresses and works once; "Sell all" sells only the coins it listed.
// Practice mode and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

async function setup({ symbols = ['COIN1', 'COIN2', 'COIN3'] } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const mints = symbols.map(() => randomAddress());
  const pos = (m, i) => ({ mint: m, symbol: symbols[i], decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1 });
  fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ mode: 'practice', positions: { practice: Object.fromEntries(mints.map((m, i) => [m, pos(m, i)])), live: {} } }));
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
  const bot = app.ctx.bot;
  const t = bot.trader;
  const s = {
    world,
    bot,
    t,
    mints,
    open: () => t.positionsList('practice').map((p) => p.symbol),
    sells: () => t.state.stats.practice.sells,
    /** Send a command and wait for a message matching `re`. */
    async ask(text, re) {
      const n = world.sent.length;
      world.say(text);
      return waitFor(() => world.sent.slice(n).find((m) => re.test(m.text)), { what: `reply to ${text}` });
    },
    yesOf: (msg) => world.buttons(msg).find((b) => b.callback_data.startsWith('sc!')).callback_data,
    noOf: (msg) => world.buttons(msg).find((b) => b.callback_data.startsWith('sc-')).callback_data,
    /** Tap and wait until the bot has handled it (nothing left unconfirmed). */
    async tap(data, msgId = 1) {
      world.tap(data, msgId);
      await waitFor(() => world.updates.length === 0, { what: `tap ${data} handled` });
      await sleep(300);
    },
    /** A sale that is not from your Telegram (e.g. a copied sell) closes `mint`. */
    closeElsewhere: (mint) => t.sellPosition('practice', mint, 1, 'copied sell'),
    sentAfter: (n, re) => world.sent.slice(n).filter((m) => re.test(m.text)),
    async close() {
      await app.stop();
      world.close();
    },
  };
  return s;
}

test('/sell 2 asks first, naming the coin and its address; nothing is sold until "Yes"', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 2', /Sell \$COIN2/);
    assert.match(q.text, new RegExp(`\\$COIN2 \\(<code>${short(s.mints[1])}</code>\\)`), 'symbol and address');
    assert.match(q.text, /#2 on your list right now/, 'no list shown yet: the current list');
    assert.deepEqual(s.open(), ['COIN1', 'COIN2', 'COIN3'], 'nothing sold yet');
    await s.tap(s.yesOf(q), q.id);
    assert.deepEqual(s.open(), ['COIN1', 'COIN3'], 'exactly COIN2 sold');
    assert.equal(s.sells(), 1);
  } finally {
    await s.close();
  }
});

test('the list moved after you saw it (#1 closed elsewhere): /sell 1 sells nothing and says so', async () => {
  const s = await setup();
  try {
    await s.ask('/positions', /Open positions/); // you see: 1 COIN1, 2 COIN2, 3 COIN3
    await s.closeElsewhere(s.mints[0]); // now COIN2 would be "#1" on a fresh list
    const n = s.world.sent.length;
    const r = await s.ask('/sell 1', /already sold/);
    assert.match(r.text, /#1 on the list I showed you .* was \$COIN1/);
    assert.match(r.text, /I didn't sell anything else/);
    assert.equal(s.sentAfter(n, /Sell \$COIN2\?/).length, 0, 'no offer to sell COIN2 as "#1"');
    await sleep(300);
    assert.deepEqual(s.open(), ['COIN2', 'COIN3']);
    assert.equal(s.sells(), 1, 'only the sale made elsewhere');
  } finally {
    await s.close();
  }
});

test('the list you saw is what /sell N uses, even after new lists are counted differently', async () => {
  const s = await setup();
  try {
    await s.ask('/positions', /Open positions/);
    await s.closeElsewhere(s.mints[0]);
    const q = await s.ask('/sell 3', /Sell \$COIN3/); // #3 on the list you saw is COIN3 (today's list has only 2)
    assert.match(q.text, /#3 on the list I showed you/);
    await s.tap(s.yesOf(q), q.id);
    assert.deepEqual(s.open(), ['COIN2']);
  } finally {
    await s.close();
  }
});

test('a stale confirmation (its coin closed before you tapped "Yes"): nothing else is sold', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 1', /Sell \$COIN1/);
    await s.closeElsewhere(s.mints[0]);
    const n = s.world.sent.length;
    await s.tap(s.yesOf(q), q.id);
    assert.equal(s.sentAfter(n, /\$COIN1 .*was already sold.*Nothing else was sold/).length, 1);
    assert.deepEqual(s.open(), ['COIN2', 'COIN3']);
    assert.equal(s.sells(), 1, 'only the sale made elsewhere');
  } finally {
    await s.close();
  }
});

test('a "Yes" button works once: tapped twice (even in one batch), it sells once', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 1', /Sell \$COIN1/);
    const yes = s.yesOf(q);
    s.world.tap(yes, q.id);
    s.world.tap(yes, q.id);
    await waitFor(() => s.world.updates.length === 0, { what: 'both taps handled' });
    await sleep(500);
    assert.equal(s.sells(), 1);
    assert.deepEqual(s.open(), ['COIN2', 'COIN3']);
    assert.ok(s.world.lastSent(/already used, so I didn't sell anything/));
    await s.tap(yes, q.id); // and again later
    assert.equal(s.sells(), 1);
  } finally {
    await s.close();
  }
});

test('after "No", the same "Yes" button sells nothing', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 1', /Sell \$COIN1/);
    await s.tap(s.noOf(q), q.id);
    await s.tap(s.yesOf(q), q.id);
    assert.ok(s.world.lastSent(/You said no to this sale, so I didn't sell anything/));
    assert.equal(s.sells(), 0);
  } finally {
    await s.close();
  }
});

test('an unknown or expired "Yes" button sells nothing', async () => {
  const s = await setup();
  try {
    await s.tap('sc!:AAAAAAAA');
    assert.ok(s.world.lastSent(/expired, so I didn't sell anything/));
    assert.equal(s.sells(), 0);
  } finally {
    await s.close();
  }
});

test('"Sell all" lists the exact coins and sells only those: a coin bought after the question is kept', async () => {
  const s = await setup({ symbols: ['COIN1', 'COIN2'] });
  try {
    const n = s.world.sent.length;
    s.world.tap('sa?:p', 1);
    const q = await waitFor(() => s.world.sent.slice(n).find((m) => /Sell all 2 practice positions\?/.test(m.text)), { what: 'sell-all question' });
    assert.match(q.text, /\$COIN1 .*\n.*\$COIN2/);
    assert.match(q.text, /A coin bought after this message is not included/);
    const late = randomAddress();
    s.t.book('practice')[late] = { mint: late, symbol: 'LATE', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now(), boughtSol: 0.1 };
    await s.tap(s.yesOf(q), q.id);
    assert.deepEqual(s.open(), ['LATE'], 'COIN1 and COIN2 sold, LATE kept');
    assert.equal(s.sells(), 2);
  } finally {
    await s.close();
  }
});

test('a sale racing another sale of the same coin: that coin is sold once, no other coin is touched', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 1', /Sell \$COIN1/);
    const elsewhere = s.closeElsewhere(s.mints[0]); // starts first, not awaited
    await s.tap(s.yesOf(q), q.id);
    await elsewhere;
    await sleep(300);
    assert.equal(s.sells(), 1, 'COIN1 sold once');
    assert.deepEqual(s.open(), ['COIN2', 'COIN3']);
    assert.ok(s.world.lastSent(/\$COIN1 .*was already sold.*Nothing else was sold/));
  } finally {
    await s.close();
  }
});

test('two confirmations tapped in one batch: each sells exactly its own coin', async () => {
  const s = await setup();
  try {
    const q1 = await s.ask('/sell 1', /Sell \$COIN1/);
    const q3 = await s.ask('/sell 3', /Sell \$COIN3/);
    s.world.tap(s.yesOf(q3), q3.id);
    s.world.tap(s.yesOf(q1), q1.id);
    await waitFor(() => s.world.updates.length === 0, { what: 'both handled' });
    await sleep(500);
    assert.deepEqual(s.open(), ['COIN2']);
    assert.equal(s.sells(), 2);
  } finally {
    await s.close();
  }
});

test('/sell $SYMBOL asks first; if two open coins share the symbol, it sells nothing and shows the list', async () => {
  const s = await setup({ symbols: ['DUP', 'DUP', 'ONE'] });
  try {
    const r = await s.ask('/sell $DUP', /More than one open coin is called/);
    assert.ok(r);
    const q = await s.ask('/sell one', /Sell \$ONE/);
    assert.match(q.text, new RegExp(short(s.mints[2])));
    await sleep(300);
    assert.equal(s.sells(), 0);
  } finally {
    await s.close();
  }
});

test('/sell ADDRESS sells exactly that coin at once', async () => {
  const s = await setup();
  try {
    await s.ask(`/sell ${s.mints[1]}`, /SOLD/);
    assert.deepEqual(s.open(), ['COIN1', 'COIN3']);
  } finally {
    await s.close();
  }
});

// L19 / R1.3 requirement change (approved): an old "Yes" (s!) button names only a coin, not a position, so it
// no longer sells at once (it used to sell its coin). It asks again, bound to the position open now, with
// its opening time; only that "Yes" sells, and only that coin. "Sell all" (sa!) still sells nothing.
test('buttons from before Stage C: "Yes" (s!) asks again for its own coin (bound to the open position); "Sell all" (sa!) sells nothing', async () => {
  const s = await setup();
  try {
    await s.tap(`s!:p:a:${s.mints[1]}`);
    assert.deepEqual(s.open(), ['COIN1', 'COIN2', 'COIN3'], 'nothing sold yet: it asks again');
    const q = s.world.lastSent(/Sell \$COIN2 \(<code>[^<]+<\/code>\) \(opened [^)]+\)\?\nThat's from an old sell button/);
    assert.ok(q, 'a fresh question for that coin, with its opening time');
    const yes = s.world.buttons(q).find((b) => b.callback_data.startsWith('sc!:'));
    await s.tap(yes.callback_data);
    assert.deepEqual(s.open(), ['COIN1', 'COIN3'], 'only that coin is sold');
    await s.tap(`s!:p:a:${s.mints[1]}`); // again: already sold, nothing else
    assert.ok(s.world.lastSent(/\$COIN2 .*is already sold, so I didn't sell anything/));
    await s.tap('sa!:p');
    assert.ok(s.world.sent.some((m) => /from before an update.*so I didn't sell anything/.test(m.text)));
    assert.deepEqual(s.open(), ['COIN1', 'COIN3']);
    assert.equal(s.sells(), 1);
  } finally {
    await s.close();
  }
});

test('restart report: sold (with a recorded sell), still open, and unknown are told apart; live "open" is unknown', async () => {
  const s = await setup();
  try {
    const at = Date.now() - 1000;
    await s.closeElsewhere(s.mints[0]); // COIN1: a recorded sell after `at`
    const gone = randomAddress(); // a coin that is no longer open and has no recorded sell
    const r = s.bot.commands.describeInterrupted({ at, sale: { mode: 'practice', coins: [{ mint: s.mints[0], symbol: 'COIN1' }, { mint: s.mints[1], symbol: 'COIN2' }, { mint: gone, symbol: 'GONE' }] } });
    assert.match(r.text, /I restarted while I was selling/);
    assert.match(r.text, /\$COIN1 \(<code>[^<]+<\/code>\): <b>sold<\/b> \(copied sell\)/);
    assert.match(r.text, /\$COIN2 \(<code>[^<]+<\/code>\): <b>still open<\/b>/);
    assert.match(r.text, /\$GONE \(<code>[^<]+<\/code>\): <b>unknown<\/b>. It's no longer open, but I have no record of selling it/);
    assert.deepEqual(s.world.buttons({ markup: r.markup }).map((b) => b.callback_data), [`s?:p:a:${s.mints[1]}`], 'only the open coin gets a button, and it asks first');
    // A sell from before the interrupted command is not taken as evidence.
    const old = s.bot.commands.describeInterrupted({ at: Date.now() + 60_000, sale: { mode: 'practice', coins: [{ mint: s.mints[0], symbol: 'COIN1' }] } });
    assert.match(old.text, /<b>unknown<\/b>/);
    // Live mode: "still listed as open" is not proof the sale didn't happen on the chain.
    const live = randomAddress();
    s.t.book('live')[live] = { mint: live, symbol: 'LIVE', decimals: 6, amount: '1', costSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() };
    const lv = s.bot.commands.describeInterrupted({ at, sale: { mode: 'live', coins: [{ mint: live, symbol: 'LIVE' }] } });
    assert.match(lv.text, /\$LIVE .*<b>unknown<\/b>.*live mode/);
    delete s.t.book('live')[live];
    assert.equal(s.t.mode, 'practice');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------- L19 (R1.3): bound to the exact position

/** The coin is sold elsewhere, then bought again: a new position of the same coin. */
async function reopen(s, mint) {
  const old = s.t.book('practice')[mint];
  await s.closeElsewhere(mint);
  s.t.book('practice')[mint] = { ...old, openedAt: Date.now() + 5, buyTx: null, amount: '2000000' };
  return s.t.book('practice')[mint];
}

test('L19: an old "Yes" (sc!) for a coin that was sold and bought again never sells the new position', async () => {
  const s = await setup();
  try {
    const q = await s.ask('/sell 1', /Sell \$COIN1 .*\(opened [^)]+\)\?/);
    const yes = s.yesOf(q);
    const fresh = await reopen(s, s.mints[0]);
    await s.tap(yes);
    assert.equal(s.t.book('practice')[s.mints[0]], fresh, 'the new position is untouched');
    assert.ok(s.world.lastSent(/the position this was for is closed, and the coin was bought again since\. I didn't sell the new position/));
  } finally {
    await s.close();
  }
});

test('L19: an old sc! record without a position binding is refused; a reused one too', async () => {
  const s = await setup();
  try {
    const confirms = s.bot.commands.confirms();
    confirms.oldrec = { mode: 'practice', coins: [{ mint: s.mints[1], symbol: 'COIN2' }], at: Date.now(), where: 'n' };
    s.t.store.saveNow();
    await s.tap('sc!:oldrec');
    assert.ok(s.world.lastSent(/from before an update and isn't tied to one position, so I didn't sell anything/));
    assert.deepEqual(s.open(), ['COIN1', 'COIN2', 'COIN3']);
    const q = await s.ask('/sell 2', /Sell \$COIN2/);
    const yes = s.yesOf(q);
    await s.tap(yes);
    await s.tap(yes);
    assert.ok(s.world.lastSent(/already used/));
    assert.equal(s.sells(), 1);
  } finally {
    await s.close();
  }
});

test('L19: /sell N after that coin was sold and bought again is refused (the list showed the earlier position)', async () => {
  const s = await setup();
  try {
    await s.ask('/positions', /COIN1/);
    await reopen(s, s.mints[0]);
    await s.ask('/sell 1', /That position is closed \(the coin was bought again at [^)]+\)\. Nothing sold\./);
    assert.deepEqual(s.open().sort(), ['COIN1', 'COIN2', 'COIN3']);
    assert.equal(s.t.book('practice')[s.mints[0]].amount, '2000000', 'the new position is untouched');
  } finally {
    await s.close();
  }
});

test('L19: /sell N after another position closed still names the coin from the list you saw', async () => {
  const s = await setup();
  try {
    await s.ask('/positions', /COIN1/);
    await s.closeElsewhere(s.mints[0]); // COIN1 closes: today's list would start with COIN2
    const q = await s.ask('/sell 2', /Sell \$COIN2 .*\?\nThat's #2 on the list I showed you/);
    assert.ok(q, '#2 is still COIN2, the coin you saw at #2');
    assert.deepEqual(s.open(), ['COIN2', 'COIN3'], 'nothing sold before "Yes"');
  } finally {
    await s.close();
  }
});

test('L19: the 🔴 sell question shows when the position was opened', async () => {
  const s = await setup();
  try {
    const n = s.world.sent.length;
    s.world.tap(`s?:p:a:${s.mints[2]}`, 1);
    await waitFor(() => s.world.edits.some((e) => /Yes, sell \$COIN3 \(opened /.test(JSON.stringify(e.markup ?? {}))), { what: 'question with time' });
    assert.ok(s.world.sent.length >= n);
  } finally {
    await s.close();
  }
});
