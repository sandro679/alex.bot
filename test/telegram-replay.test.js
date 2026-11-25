// Telegram commands around a restart: duplicates and replays (R1–R3).
//
// The fake Telegram (fakeworld.js) follows the Bot API rule: "An update is considered confirmed as
// soon as getUpdates is called with an offset higher than its update_id." Confirmed updates are
// deleted; unconfirmed ones are delivered again after a restart.
//
// A crash is simulated in-process: the copy stops polling right after handling a command, before
// its next getUpdates call. (Real process kills are in telegram-crash.test.js.)
// Tests marked todo describe the required behaviour that later stages implement; they run and
// report, but do not fail the suite until their stage removes the todo mark.
// Practice mode and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';
import { Commands } from '../src/commands.js';
import { Telegram } from '../src/telegram.js';

// Count every command from the very first poll (the restarted bot handles its backlog immediately),
// and simulate a crash: the copy stops right after handling, before its next getUpdates call.
const hook = { handled: null, run: 0, crashAfter: null, noLog: false };
// noLog: start the bot without its command log (as v4.7.0), to test the commands themselves when
// they really run twice.
const origStart = Telegram.prototype.start;
Telegram.prototype.start = function (...a) {
  if (hook.noLog) this.cmdLog = null;
  return origStart.apply(this, a);
};
const origHandle = Commands.prototype.handle;
Commands.prototype.handle = async function (cmd, args = []) {
  hook.handled?.push({ run: hook.run, cmd, args: args.join(' '), kind: 'typed' });
  const r = await origHandle.call(this, cmd, args);
  if (hook.crashAfter?.(cmd, args)) this.tg.running = false;
  return r;
};
const origCallback = Commands.prototype.handleCallback;
Commands.prototype.handleCallback = async function (data, cq) {
  hook.handled?.push({ run: hook.run, cmd: data, args: '', kind: 'tap' });
  const r = await origCallback.call(this, data, cq);
  if (hook.crashAfter?.(data, [])) this.tg.running = false;
  return r;
};

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One test world: fake chain + Telegram, a bot folder, and helpers to start / crash / restart the app. */
async function setupWorld({ positions = 0 } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  // The fake Telegram follows the real confirmation rule (see fakeworld.js), plus small helpers here.
  const tg = {
    say: (text, ageSec = 0) => world.say(text, OWNER, {}, { ageSec }),
    tap: (data, messageId) => world.tap(data, messageId),
    unconfirmed: (u) => world.unconfirmed(u),
    get getUpdatesCalls() { return world.getUpdatesCalls; },
    get sent() { return world.sent; },
  };
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const mints = Array.from({ length: positions }, () => randomAddress());
  if (positions) {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const book = Object.fromEntries(mints.map((m, i) => [m, { mint: m, symbol: `COIN${i + 1}`, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1 }]));
    fs.writeFileSync(path.join(root, 'data', 'state.json'), JSON.stringify({ mode: 'practice', positions: { practice: book, live: {} } }));
  }
  const env = { ...world.env };
  const handled = []; // every command any copy of the bot ran: { run, cmd, args }
  let run = 0;
  let app = null;
  const start = async ({ crashAfter = null, noLog = false } = {}) => {
    run++;
    hook.handled = handled;
    hook.run = run;
    hook.crashAfter = crashAfter;
    hook.noLog = noLog;
    app = await createApp({ rootDir: root, port: 0, env, log: quietLog, onQuit: () => {} });
    await waitFor(() => app.ctx.bot, { what: 'bot' });
    await waitFor(() => app.ctx.bot.tg.polledOnce, { what: 'first poll' });
    return app;
  };
  const stop = async () => {
    await app.stop();
    app = null;
  };
  const trader = () => app.ctx.bot.trader;
  const close = async () => {
    if (app) await stop();
    world.close();
  };
  return { world, tg, root, mints, handled, start, stop, trader, close, runs: () => handled };
}
const count = (handled, cmd) => handled.filter((h) => h.cmd === cmd).length;
/**
 * Waits until the running command is marked done in the command log. Stopping earlier means the
 * command was interrupted mid-way, which Stage D treats differently (an interrupted /pause is
 * re-applied), so tests about a *handled* command must wait for this.
 */
const commandDone = (w) => waitFor(() => (w.trader().state.telegram?.open ?? null) === null, { what: 'command marked done' });

// ------------------------------------------------------------------ when is an update confirmed?

test('SEMANTICS: a handled update is confirmed only by the bot\'s next getUpdates call (offset higher than its id)', async () => {
  const w = await setupWorld();
  try {
    await w.start();
    const u = w.tg.say('/status');
    await waitFor(() => count(w.handled, 'status') === 1, { what: '/status handled' });
    await waitFor(() => !w.tg.unconfirmed(u), { what: 'confirmation', timeoutMs: 5000 });
    const confirming = w.tg.getUpdatesCalls.find((c) => c.offset > u.update_id);
    assert.ok(confirming, 'a later getUpdates carried a higher offset');
    assert.equal(confirming.offset, u.update_id + 1);
  } finally {
    await w.close();
  }
});

test('SEMANTICS: a slow command keeps its update unconfirmed until it finishes (the window for a replay)', async () => {
  const w = await setupWorld();
  try {
    const app = await w.start();
    const bot = app.ctx.bot;
    let release;
    const gate = new Promise((r) => (release = r));
    const inner = bot.tg.onCommand;
    bot.tg.onCommand = async (cmd, args, msg) => {
      if (cmd === 'today') await gate; // pretend this command takes long
      return inner(cmd, args, msg);
    };
    const u = w.tg.say('/today');
    await waitFor(() => count(w.handled, 'today') === 0 && w.tg.getUpdatesCalls.some((c) => c.offset <= u.update_id), { what: 'delivered' });
    await sleep(800);
    assert.equal(w.tg.unconfirmed(u), true, 'still unconfirmed while the command runs');
    release();
    await waitFor(() => !w.tg.unconfirmed(u), { what: 'confirmed after it finished', timeoutMs: 5000 });
  } finally {
    await w.close();
  }
});

// ------------------------------------------------------------------ restarts

test('PROTECTION: after a normal restart, an already-confirmed command is not run again', async () => {
  const w = await setupWorld();
  try {
    await w.start();
    w.tg.say('/pause');
    await waitFor(() => w.trader().state.paused, { what: 'paused' });
    await commandDone(w);
    await sleep(600); // the next poll confirms it
    await w.stop();
    await w.start();
    await sleep(1500);
    assert.equal(count(w.handled, 'pause'), 1);
  } finally {
    await w.close();
  }
});

// R1 (fixed in Stage B by the command log). v4.7.0 ran the command a second time.
test('R1 (fixed in Stage B): a crash after handling a typed command but before the next poll does not run it again', async () => {
  const w = await setupWorld();
  try {
    await w.start({ crashAfter: (c) => c === 'pause' });
    const u = w.tg.say('/pause');
    await waitFor(() => w.trader().state.paused, { what: 'paused' });
    await commandDone(w);
    await sleep(500);
    assert.equal(w.tg.unconfirmed(u), true, 'never confirmed (the crash came before the next poll)');
    await w.stop();
    await w.start();
    await sleep(1500);
    assert.deepEqual(w.handled.filter((h) => h.cmd === 'pause').map((h) => h.run), [1], '/pause ran once, in the first run only');
  } finally {
    await w.close();
  }
});

test('PROTECTION: button taps are never re-run after a restart, even unconfirmed', async () => {
  const w = await setupWorld();
  try {
    await w.start({ crashAfter: (c) => c === 'pause:1' });
    w.tg.tap('pause:1', 1);
    await waitFor(() => w.trader().state.paused, { what: 'paused by the tap' });
    await commandDone(w);
    await w.stop();
    await w.start();
    await sleep(1500);
    assert.equal(count(w.handled, 'pause:1'), 1, 'run once only');
  } finally {
    await w.close();
  }
});

test('PROTECTION: an unconfirmed typed command older than 2 minutes is not re-run', async () => {
  const w = await setupWorld();
  try {
    await w.start({ crashAfter: (c) => c === 'pause' });
    const u = w.tg.say('/pause');
    await waitFor(() => w.trader().state.paused, { what: 'paused' });
    await commandDone(w);
    await w.stop();
    u.message.date -= 130; // the restart took more than 2 minutes
    await w.start();
    await sleep(1500);
    assert.equal(count(w.handled, 'pause'), 1);
  } finally {
    await w.close();
  }
});

// ------------------------------------------------------------------ is a replay safe and consistent?

async function replay(cmdText, cmdName, { positions = 0, before = null, noLog = false } = {}) {
  const w = await setupWorld({ positions });
  await w.start({ crashAfter: (c) => c === cmdName, noLog });
  if (before) await before(w);
  w.tg.say(cmdText);
  await waitFor(() => count(w.handled, cmdName) === 1, { what: `${cmdText} handled` });
  await sleep(1200); // let it finish (sells etc.)
  const once = snapshot(w);
  await w.stop();
  await w.start({ noLog });
  if (noLog) await waitFor(() => count(w.handled, cmdName) === 2, { what: `${cmdText} run a second time`, timeoutMs: 5000 });
  await sleep(1500); // the restarted bot handles its backlog
  const twice = snapshot(w);
  return { w, once, twice, runs: count(w.handled, cmdName) };
}
function snapshot(w) {
  const t = w.trader();
  return { mode: t.mode, paused: t.state.paused, buySol: t.settings().buySol, wallets: Object.values(t.state.wallets).map((x) => `${x.name}|${x.buySol ?? ''}|${x.paused ? 'paused' : ''}`).sort(), open: t.positionsList('practice').map((p) => p.symbol).sort(), sells: t.state.stats.practice.sells };
}

for (const [label, text, name, opts] of [
  ['/pause', '/pause', 'pause', {}],
  ['/resume', '/resume', 'resume', { before: async (w) => w.trader().setPaused(true) }],
  ['/set buy 0.2', '/set buy 0.2', 'set', {}],
  ['/sell all', '/sell all', 'sell', { positions: 2 }],
  ['/add (same wallet twice)', null, 'add', {}],
  ['/remove', null, 'remove', {}],
  ['/live CONFIRM (empty bot wallet)', '/live CONFIRM', 'live', {}],
  // Stage D: these may run again after an interruption, so they must be safe to run twice too.
  ['/size king 0.2', '/size king 0.2', 'size', { king: true }],
  ['/resume king (one paused wallet)', '/resume king', 'resume', { king: 'paused' }],
  ['/rename king queen', '/rename king queen', 'rename', { king: true }],
  ['/practice', '/practice', 'practice', {}],
]) {
  const setup = () => {
    const addr = randomAddress();
    const cmdText = text ?? (name === 'add' ? `/add ${addr} king` : '/remove king');
    const before =
      name === 'remove' || opts.king
        ? async (w) => {
            await w.trader().addWallet(addr, 'king');
            if (opts.king === 'paused') w.trader().state.wallets[addr].paused = true;
            if (opts.before) await opts.before(w);
          }
        : opts.before;
    return { cmdText, before };
  };
  // The command itself: really run twice (command log off), the result equals running it once.
  test(`IDEMPOTENT (command log off): ${label} run twice gives the same result as once`, async () => {
    const { cmdText, before } = setup();
    const { w, once, twice, runs } = await replay(cmdText, name, { ...opts, before, noLog: true });
    try {
      assert.equal(runs, 2, 'it really ran twice');
      assert.deepEqual(twice, once);
      assert.equal(twice.mode, 'practice', 'practice mode');
    } finally {
      await w.close();
    }
  });
  // The command log: the same crash, and the command runs only once.
  test(`ONCE (command log on): ${label} delivered again after a crash runs only once, same result`, async () => {
    const { cmdText, before } = setup();
    const { w, once, twice, runs } = await replay(cmdText, name, { ...opts, before });
    try {
      assert.equal(runs, 1, 'it ran once');
      assert.deepEqual(twice, once);
      assert.equal(twice.mode, 'practice', 'practice mode');
    } finally {
      await w.close();
    }
  });
}

// R2 (fixed in Stages B–C). v4.7.0's replay sold COIN2 as well. Since Stage C, "/sell 1" asks first
// with a one-time button bound to COIN1's address; the sale happens on the tap.
test('R2 (fixed in Stages B–C): after a crash, "/sell 1" never sells a coin other than the one it named', async () => {
  const w = await setupWorld({ positions: 2 });
  try {
    await w.start({ crashAfter: (c) => c.startsWith('sc!') });
    w.tg.say('/sell 1');
    const ask = await waitFor(() => w.world.lastSent(/Sell \$COIN1/), { what: 'the question naming COIN1' });
    const yes = w.world.buttons(ask).find((b) => b.callback_data.startsWith('sc!'));
    w.tg.tap(yes.callback_data, ask.id);
    await waitFor(() => w.trader().positionsList('practice').length === 1, { what: 'COIN1 sold' });
    await sleep(800);
    const once = snapshot(w);
    assert.deepEqual(once.open, ['COIN2'], 'the first run sold COIN1');
    await w.stop();
    await w.start();
    await sleep(1500);
    const twice = snapshot(w);
    assert.deepEqual(twice.open, ['COIN2'], 'COIN2 is still open: nobody asked to sell it');
    assert.equal(twice.sells, 1);
  } finally {
    await w.close();
  }
});

// R3 (fixed in Stage B by the command log). v4.7.0's replayed /resume undid your later Pause.
test('R3 (fixed in Stage B): /resume typed and Pause tapped in one batch, then a crash: after restart the bot is still paused', async () => {
  const w = await setupWorld();
  try {
    await w.start({ crashAfter: (c) => c === 'pause:1' });
    w.trader().setPaused(true);
    // Both arrive in the same getUpdates batch, so neither is confirmed before the crash.
    w.tg.say('/resume');
    w.tg.tap('pause:1', 1); // your last action: Pause
    await waitFor(() => count(w.handled, 'pause:1') === 1, { what: 'both handled' });
    assert.equal(w.trader().state.paused, true, 'before the crash: paused, as you last asked');
    await w.stop();
    await w.start();
    await sleep(1500);
    assert.equal(w.trader().state.paused, true, 'still paused after the restart');
  } finally {
    await w.close();
  }
});

test('PROTECTION: /resume then Pause sent one poll apart, then a crash: after restart the bot stays paused', async () => {
  const w = await setupWorld();
  try {
    await w.start({ crashAfter: (c) => c === 'pause:1' });
    w.trader().setPaused(true);
    const r = w.tg.say('/resume');
    await waitFor(() => !w.tg.unconfirmed(r), { what: '/resume confirmed' });
    w.tg.tap('pause:1', 1);
    await waitFor(() => w.trader().state.paused, { what: 'paused by the tap' });
    await commandDone(w);
    await w.stop();
    await w.start();
    await sleep(1500);
    assert.equal(w.trader().state.paused, true);
    assert.equal(count(w.handled, 'resume'), 1);
  } finally {
    await w.close();
  }
});

// ------------------------------------------------------------------ never silently discard (Stage D)

test('REQUIRED (Stage D): a typed command older than 2 minutes is not run, and you are told which one', async () => {
  const w = await setupWorld({ positions: 1 });
  try {
    w.tg.say('/sell 1', 130); // sent while the bot was off, more than 2 minutes before it started
    await w.start();
    await sleep(1500);
    assert.equal(count(w.handled, 'sell'), 0, 'not run');
    assert.deepEqual(w.trader().positionsList('practice').map((p) => p.symbol), ['COIN1']);
    assert.ok(w.tg.sent.some((m) => /didn't run/i.test(m.text) && m.text.includes('/sell 1')), 'a message names /sell 1');
  } finally {
    await w.close();
  }
});
