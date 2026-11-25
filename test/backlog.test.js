// Stage D: everything that piled up while the bot was off (and a command that was interrupted) is
// planned before any of it runs. Latest choice per thing changed; money commands and live mode ask
// again; AI messages are not run; taps never run; an interrupted /pause or /practice is re-applied
// unless something newer for the same thing wins; restart notices go through a saved outbox.
// Each test writes the saved state and the waiting Telegram messages first, then starts the bot.
// Practice mode, an empty fake bot wallet and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { tmpDir, quietLog, waitFor, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';
import { fakeAiServer } from './fakeai.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * state: extra fields for state.json (paused, telegram, overrides, wallets…); positions: symbols of
 * open practice coins. Returns helpers; call start() after queueing messages with say()/tap().
 */
async function world({ state = {}, positions = [], ai = null } = {}) {
  const w = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const mints = positions.map(() => randomAddress());
  const book = Object.fromEntries(mints.map((m, i) => [m, { mint: m, symbol: positions[i], decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1 }]));
  const file = path.join(root, 'data', 'state.json');
  fs.writeFileSync(file, JSON.stringify({ mode: 'practice', positions: { practice: book, live: {} }, ...state }));
  const env = { ...w.env, ...(ai ? { AI_PROVIDER: 'claude', AI_API_KEY: 'test-only-fake-ai-key-0000000000', AI_BASE_URL: ai.url } : {}) };
  let app = null;
  const k = {
    w,
    mints,
    say: (text, ageSec = 5) => w.say(text, OWNER, {}, { ageSec }),
    tap: (data) => w.tap(data, 1),
    async start() {
      app = await createApp({ rootDir: root, port: 0, env, log: quietLog, onQuit: () => {} });
      await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'first poll' });
      await waitFor(() => w.updates.length === 0, { what: 'backlog handled' });
      await sleep(400);
      return app;
    },
    t: () => app.ctx.bot.trader,
    bot: () => app.ctx.bot,
    disk: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    /** Adds fields to the saved state before start() (e.g. an interrupted command's record). */
    writeState: (extra) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...extra })),
    sent: (re) => w.sent.filter((m) => re.test(m.text)),
    // The notice after the backlog (not the fresh-confirmation questions, which are separate messages).
    notice: () => w.sent.find((m) => /While I was off, you tapped|Not run, because|I didn't run these|I restarted while|I didn't answer|I've asked you to confirm again|but I can't confirm that/.test(m.text)),
    async close() {
      if (app) await app.stop();
      w.close();
    },
  };
  return k;
}

/**
 * A command that was running when the bot stopped: Telegram still has its message (unless
 * redeliver is false) and the saved state has its "in progress" record. Call before later messages.
 */
function interrupted(k, { cmd, args = [], ageSec = 5, redeliver = true }) {
  const text = `/${cmd}${args.length ? ` ${args.join(' ')}` : ''}`;
  const u = k.w.say(text, OWNER, {}, { ageSec });
  if (!redeliver) k.w.updates = k.w.updates.filter((x) => x !== u);
  const open = { u: u.update_id, k: `m:${OWNER}:${u.message.message_id}`, at: Date.now() - ageSec * 1000, type: 'typed', cmd, args, risk: 'action' };
  k.writeState({ telegram: { handled: [], open } });
  return open;
}
async function withWorld(opts, fn) {
  const k = await world(opts);
  try {
    await fn(k);
    assert.equal(k.t().mode, 'practice', 'practice mode');
  } finally {
    await k.close();
  }
}

// ------------------------------------------------------------------ pause / resume (latest choice)

test('bot off: /resume, then tapped Pause → nothing runs, still paused; the notice says why and offers Resume', async () => {
  await withWorld({ state: { paused: true } }, async (k) => {
    k.say('/resume');
    k.tap('pause:1');
    await k.start();
    assert.equal(k.t().state.paused, true);
    const n = k.notice();
    assert.match(n.text, /Not run, because you chose something newer for the same thing:\n• <code>\/resume<\/code> \(\d\d:\d\d\) → ⏸ Pause buys/);
    assert.match(n.text, /While I was off, you tapped 1 button/);
    assert.match(n.text, /Now: buys ⏸ paused/);
    assert.deepEqual(k.w.buttons(n).map((b) => b.callback_data), ['pause:0']);
  });
});

test('bot off: tapped Pause, then /resume → /resume runs (your latest choice)', async () => {
  await withWorld({ state: { paused: true } }, async (k) => {
    k.tap('pause:1');
    k.say('/resume');
    await k.start();
    assert.equal(k.t().state.paused, false);
    assert.match(k.notice().text, /While I was off, you tapped 1 button/);
  });
});

test('bot off: /pause, then /resume → only /resume runs; /pause is listed as replaced', async () => {
  await withWorld({}, async (k) => {
    k.say('/pause');
    k.say('/resume');
    await k.start();
    assert.equal(k.t().state.paused, false);
    assert.match(k.notice().text, /<code>\/pause<\/code> \(\d\d:\d\d\) → <code>\/resume<\/code>/);
  });
});

test('bot off: /resume sent more than 2 minutes before the start → not run, and listed with its time', async () => {
  await withWorld({ state: { paused: true } }, async (k) => {
    k.say('/resume', 300);
    await k.start();
    assert.equal(k.t().state.paused, true);
    assert.match(k.notice().text, /I didn't run these, because you sent them more than 2 minutes before I started: <code>\/resume<\/code> \(\d\d:\d\d\)/);
  });
});

test('bot off: /pause sent within 2 minutes, nothing else → it simply runs, no notice', async () => {
  await withWorld({}, async (k) => {
    k.say('/pause');
    await k.start();
    assert.equal(k.t().state.paused, true);
    assert.equal(k.notice(), undefined);
  });
});

// ------------------------------------------------------------------ practice / live

test('bot off: /live CONFIRM, then tapped "Back to practice" → /live CONFIRM is not run and not asked about', async () => {
  await withWorld({}, async (k) => {
    k.say('/live CONFIRM');
    k.tap('mode:p');
    await k.start();
    assert.equal(k.sent(/confirm again/).length, 0);
    assert.match(k.notice().text, /<code>\/live CONFIRM<\/code> \(\d\d:\d\d\) → 🧪 Back to practice/);
  });
});

test('bot off: /practice, then /live CONFIRM → never switches by itself; asks for a fresh confirmation', async () => {
  await withWorld({}, async (k) => {
    k.say('/practice');
    k.say('/live CONFIRM');
    await k.start();
    assert.ok(k.sent(/You sent <code>\/live CONFIRM<\/code> while I was off, so I didn't switch to live/).length);
    assert.match(k.notice().text, /I didn't do it: I've asked you to confirm again/);
  });
});

// ------------------------------------------------------------------ money commands and AI messages

test('bot off: /sell ADDRESS → nothing sold; a one-time confirmation for that coin', async () => {
  await withWorld({ positions: ['COIN1', 'COIN2'] }, async (k) => {
    k.say(`/sell ${k.mints[0]}`);
    await k.start();
    assert.equal(k.t().positionsList('practice').length, 2, 'nothing sold');
    const q = k.sent(/Sell \$COIN1 \(<code>/)[0];
    assert.ok(q, 'asks about exactly COIN1');
    assert.ok(k.w.buttons(q).some((b) => b.callback_data.startsWith('sc!')));
  });
});

test('bot off: /sell all → nothing sold; the confirmation lists the coins and sells only those', async () => {
  await withWorld({ positions: ['COIN1', 'COIN2'] }, async (k) => {
    k.say('/sell all');
    await k.start();
    assert.equal(k.t().positionsList('practice').length, 2, 'nothing sold');
    const q = k.sent(/You sent <code>\/sell all<\/code> while I was off, so I haven't sold anything/)[0];
    assert.match(q.text, /\$COIN1 .*\n.*\$COIN2/);
    const late = randomAddress();
    k.t().book('practice')[late] = { mint: late, symbol: 'LATE', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now(), boughtSol: 0.1 };
    k.w.tap(k.w.buttons(q).find((b) => b.callback_data.startsWith('sc!')).callback_data, q.id);
    await waitFor(() => k.t().positionsList('practice').length === 1, { what: 'sold the two listed coins' });
    assert.deepEqual(k.t().positionsList('practice').map((p) => p.symbol), ['LATE']);
  });
});

test('bot off: a message to the AI is not processed, the notice never shows its text, and the AI is not asked', async () => {
  const ai = await fakeAiServer();
  try {
    await withWorld({ ai }, async (k) => {
      k.say('please sell everything you secret phrase');
      await k.start();
      assert.equal(ai.requests.length, 0, 'the AI was not asked');
      assert.match(k.notice().text, /I didn't answer your message from \d\d:\d\d: it was sent while I was off. Send it again/);
      assert.ok(!k.w.sent.some((m) => /secret phrase/.test(m.text)), 'the text is never shown');
    });
  } finally {
    ai.close();
  }
});

test('bot off: a keyboard button ("📊 Positions") still opens its screen', async () => {
  await withWorld({ positions: ['COIN1'] }, async (k) => {
    k.say('📊 Positions');
    await k.start();
    assert.ok(k.sent(/Open positions/).length);
  });
});

// ------------------------------------------------------------------ interrupted commands

test('interrupted /pause (10 minutes old), nothing newer → re-applied, and you are told', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'pause', ageSec: 600 });
    await k.start();
    assert.equal(k.t().state.paused, true);
    assert.match(k.notice().text, /♻️ I restarted while running <code>\/pause<\/code> \(\d\d:\d\d\), so I ran it again/);
    assert.equal(k.disk().telegram.open, null, 'the record is closed');
  });
});

test('interrupted /pause, Telegram no longer has the message → still re-applied from the saved record', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'pause', ageSec: 600, redeliver: false });
    await k.start();
    assert.equal(k.t().state.paused, true);
    assert.match(k.notice().text, /so I ran it again/);
  });
});

test('interrupted /pause, then a newer /resume → the newer choice wins: buying', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'pause', ageSec: 600 });
    k.say('/resume');
    await k.start();
    assert.equal(k.t().state.paused, false);
    assert.match(k.notice().text, /<code>\/pause<\/code> \(\d\d:\d\d\) → <code>\/resume<\/code>/);
  });
});

test('interrupted /pause, then an old /resume (can\'t be confirmed) → to be safe, paused; you are told why', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'pause', ageSec: 900 });
    k.say('/resume', 600);
    await k.start();
    assert.equal(k.t().state.paused, true);
    const n = k.notice();
    assert.match(n.text, /🛡 I restarted while running <code>\/pause<\/code>.*You chose <code>\/resume<\/code>.*it was sent more than 2 minutes before I started.*to be safe buying is ⏸ paused/s);
    assert.deepEqual(k.w.buttons(n).map((b) => b.callback_data), ['pause:0'], 'one tap to resume');
  });
});

test('interrupted /pause, then a Resume tap (taps never run) → to be safe, paused; you are told why', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'pause' });
    k.tap('pause:0');
    await k.start();
    assert.equal(k.t().state.paused, true);
    assert.match(k.notice().text, /You chose ▶️ Resume buys after it, but I can't confirm that \(it was a button tapped while I was off\), so to be safe buying is ⏸ paused/);
  });
});

test('interrupted /practice, then /live CONFIRM → practice (safe default) and a fresh confirmation; never live', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'practice', ageSec: 600 });
    k.say('/live CONFIRM');
    await k.start();
    assert.match(k.notice().text, /to be safe the bot is in 🧪 practice mode/);
    assert.ok(k.sent(/so I didn't switch to live/).length);
  });
});

test('interrupted /set buy 0.2 (fresh), nothing newer → run again', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'set', args: ['buy', '0.2'] });
    await k.start();
    assert.equal(k.t().settings().buySol, 0.2);
    assert.match(k.notice().text, /I restarted while running <code>\/set buy 0.2<\/code> \(\d\d:\d\d\), so I ran it again/);
  });
});

test('interrupted /set buy 0.2 (old) → not run again, and you are told', async () => {
  await withWorld({}, async (k) => {
    const before = k.disk().overrides?.buySol;
    interrupted(k, { cmd: 'set', args: ['buy', '0.2'], ageSec: 600 });
    await k.start();
    assert.equal(k.t().state.overrides.buySol, before);
    assert.match(k.notice().text, /I restarted while running <code>\/set buy 0.2<\/code> .*more than 2 minutes old, so I didn't run it again/);
  });
});

test('interrupted /set buy 0.2, then a settings button tapped → neither runs', async () => {
  await withWorld({}, async (k) => {
    interrupted(k, { cmd: 'set', args: ['buy', '0.2'] });
    k.tap('set:buy:0.25');
    await k.start();
    assert.equal(k.t().state.overrides.buySol, undefined);
    assert.match(k.notice().text, /<code>\/set buy 0.2<\/code> \(\d\d:\d\d\) → a settings button/);
  });
});

test('interrupted /sell ADDRESS (a money command) is never run again, even with nothing newer', async () => {
  await withWorld({ positions: ['COIN1'] }, async (k) => {
    const u = k.w.say(`/sell ${k.mints[0]}`, OWNER, {}, { ageSec: 5 });
    k.writeState({ telegram: { handled: [], open: { u: u.update_id, k: `m:${OWNER}:${u.message.message_id}`, at: Date.now() - 5000, type: 'typed', cmd: 'sell', args: [k.mints[0]], risk: 'action', sale: { mode: 'practice', coins: [{ mint: k.mints[0], symbol: 'COIN1' }] } } } });
    await k.start();
    assert.equal(k.t().positionsList('practice').length, 1, 'not sold');
    assert.ok(k.sent(/I restarted while I was selling \$COIN1/).length);
  });
});

// ------------------------------------------------------------------ wallets

test('bot off: /add X, then /remove X → same result as running both: not copied', async () => {
  await withWorld({}, async (k) => {
    const X = randomAddress();
    k.say(`/add ${X} king`);
    k.say('/remove king');
    await k.start();
    assert.equal(k.t().state.wallets[X], undefined);
  });
});

test('bot off: /add X king, then /size king 0.2 → both run, in order', async () => {
  await withWorld({}, async (k) => {
    const X = randomAddress();
    k.say(`/add ${X} king`);
    k.say('/size king 0.2');
    await k.start();
    assert.equal(k.t().state.wallets[X]?.buySol, 0.2);
  });
});

// ------------------------------------------------------------------ the outbox

test('outbox: Telegram refuses the notice (an error answer) → it is delivered on a later try, without a duplicate mark', async () => {
  await withWorld({ state: { paused: true } }, async (k) => {
    let refused = 0;
    k.w.intercept = async (area, method, body) => {
      if (area === 'telegram' && method === 'sendMessage' && /While I was off/.test(body.text) && refused < 1) {
        refused++;
        return { status: 500, body: { ok: false, error_code: 500, description: 'Internal Server Error' } };
      }
      return undefined;
    };
    k.tap('pause:1');
    await k.start();
    assert.equal(refused, 1);
    assert.equal(k.notice(), undefined, 'not delivered yet');
    assert.equal(k.disk().telegram.outbox.length, 1, 'kept in the outbox');
    await waitFor(() => k.notice(), { what: 'delivered on a later try', timeoutMs: 70_000 });
    assert.doesNotMatch(k.notice().text, /may have sent this already/);
    await sleep(300);
    assert.equal(k.disk().telegram.outbox.length, 0);
  });
});

test('outbox: a notice saved before a crash is sent after the start; one that may have gone out is marked', async () => {
  await withWorld({}, async (k) => {
    k.writeState({ telegram: { handled: [], open: null, outbox: [{ text: 'NOTICE-A', at: Date.now() - 5000, uncertain: false }, { text: 'NOTICE-B', at: Date.now() - 5000, uncertain: true }] } });
    await k.start();
    await waitFor(() => k.sent(/NOTICE-B/).length, { what: 'both delivered' });
    assert.equal(k.sent(/NOTICE-A/)[0].text, 'NOTICE-A');
    assert.match(k.sent(/NOTICE-B/)[0].text, /^<i>\(I may have sent this already.\)<\/i>\nNOTICE-B$/);
    await sleep(300);
    assert.equal(k.disk().telegram.outbox.length, 0);
  });
});

test('outbox: a notice older than 24 hours is dropped (and written to the bot log), not sent', async () => {
  await withWorld({}, async (k) => {
    k.writeState({ telegram: { handled: [], open: null, outbox: [{ text: 'TOO-OLD', at: Date.now() - 25 * 60 * 60 * 1000, uncertain: false }] } });
    await k.start();
    await sleep(500);
    assert.equal(k.sent(/TOO-OLD/).length, 0);
    assert.equal(k.disk().telegram.outbox.length, 0);
  });
});

// ------------------------------------------------------------------ Stage F fix

test('planner: money commands in the backlog ask again even when dated after the start (no clock decides a sale); other commands are unchanged', async () => {
  await withWorld({ positions: ['COIN1'] }, async (k) => {
    await k.start();
    const now = Date.now();
    const item = (u, cmd, args) => ({ update: { update_id: u }, type: 'typed', cmd, args, at: now + 5000 }); // "sent" 5 s after the start
    const plan = k.bot().commands.planBacklog([item(1, 'sell', [k.mints[0]]), item(2, 'sell', ['all']), item(3, 'live', ['CONFIRM']), item(4, 'set', ['buy', '0.2']), item(5, 'status', [])], { now, startedAt: now - 1000 });
    assert.deepEqual(plan.items.map((it) => it.decision.action), ['ask', 'ask', 'ask', 'run', 'run']);
    assert.equal(k.t().positionsList('practice').length, 1, 'planning sells nothing');
  });
});
