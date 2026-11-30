// Crash tests for Telegram commands (R1–R3 remediation): the bot runs as a real separate process and
// is killed hard (SIGKILL) at chosen moments, then started again on the same folder.
//
// Tests marked todo describe the required behaviour that a later stage implements (named in the
// mark). They run and report but do not fail the suite until their stage removes the mark.
// Tests without a mark already hold for v4.7.0 and must keep holding.
// Practice mode, an empty fake bot wallet and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crashWorld, confirms, sends, sleep, askSell } from './crashkit.js';
import { fakeAiServer } from './fakeai.js';
import { waitFor } from './helpers.js';

const SETTLE = 1500; // after a restart: time to handle the backlog
const runsOf = (k, cmd) => k.started(cmd).map((s) => s.run);
const sellTaps = (k) => k.started().filter((x) => x.cmd.startsWith('sc!')).map((x) => x.run);
/** The restart report names `coin` (symbol and address) with this outcome. */
const reported = (k, coin, outcome) => k.sent(/I restarted while I was selling/).some((m) => new RegExp(`\\$${coin} \\(<code>[^<]+</code>\\): <b>${outcome}</b>`).test(m.text));
const mustBePractice = (k) => assert.equal(k.state().mode ?? 'practice', 'practice', 'still practice mode');

async function withWorld(opts, fn, { expectCrash = null } = {}) {
  const k = await crashWorld(opts);
  try {
    await fn(k);
    mustBePractice(k);
    assert.deepEqual(k.errors().filter((e) => e.kind === 'crash' && !(expectCrash && expectCrash.test(e.text))), [], 'no unexpected crash');
  } finally {
    await k.close();
  }
}

// ------------------------------------------------------------------ crash points for one command

test('crash, then a command sent while the bot is down: it runs exactly once after the restart (within 2 minutes)', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    await k.killWhen((area, method) => area === 'telegram' && method === 'getUpdates');
    k.world.say('/pause');
    assert.deepEqual(runsOf(k, 'pause'), [], 'not run before the restart');
    await k.start();
    await waitFor(() => k.state().paused === true, { what: 'paused after the restart' });
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'pause'), [2]);
  });
});

test('crash at "⏳ Selling…" after you tapped Yes: not sold again; the report names COIN1 as still open; the used button sells nothing', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const { ask, yes } = await askSell(k);
    const kill = k.killWhen(sends(/Selling/));
    k.world.tap(yes, ask.id);
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(sellTaps(k), [1], 'the sale is not run again');
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2'], 'nothing sold');
    assert.ok(reported(k, 'COIN1', 'still open'), 'the report names COIN1: still open');
    k.world.tap(yes, ask.id); // the same "Yes" again, after the restart
    await waitFor(() => k.sent(/already used, so I didn't sell anything/).length, { what: 'used button refused' });
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2']);
  });
});

test('crash during the sale (at its Jupiter request): not sold again, COIN2 untouched, the report names COIN1 as still open', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const { ask, yes } = await askSell(k);
    const kill = k.killWhen((area, method, q) => area === 'jupiter' && q.inputMint === k.mints[0] && k.sent(/Selling/).length > 0);
    k.world.tap(yes, ask.id);
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(sellTaps(k), [1]);
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2']);
    assert.ok(reported(k, 'COIN1', 'still open'));
  });
});

test('crash right after the sale (at its "SOLD" message): not sold again, COIN2 untouched, the report matches what was saved', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const { ask, yes } = await askSell(k);
    const kill = k.killWhen(sends(/SOLD/));
    k.world.tap(yes, ask.id);
    await kill;
    const savedOpen = k.openCoins().includes('COIN1'); // the bot saves a sale 150 ms later: either can be on disk
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(sellTaps(k), [1]);
    assert.ok(k.openCoins().includes('COIN2'));
    assert.ok(reported(k, 'COIN1', savedOpen ? 'still open' : 'sold'), `report says ${savedOpen ? 'still open' : 'sold'}, as saved`);
    assert.ok(!reported(k, 'COIN1', savedOpen ? 'sold' : 'still open'));
  });
});

test('R1 (real kill): crash after /pause was handled, before its confirmation: not run again, still paused', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const u = k.world.say('/pause');
    await k.killWhen(confirms(u));
    // v4.7.0 saves 150 ms later, and the next poll comes sooner: a hard kill here loses the pause.
    assert.equal(k.state().paused, true, 'the pause was saved before the next poll');
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'pause'), [1]);
    assert.equal(k.state().paused, true);
  });
});

test('R2 (real kill): crash after the sale, before Telegram confirmed the tap: COIN2 is never sold', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const { ask, yes } = await askSell(k);
    const tap = { update_id: k.world.nextUpdateId };
    const kill = k.killWhen(confirms(tap));
    k.world.tap(yes, ask.id);
    await kill;
    assert.equal(k.sent(/SOLD/).length, 1, 'COIN1 was sold before the crash');
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(sellTaps(k), [1]);
    assert.deepEqual(k.openCoins(), ['COIN2']);
  });
});

test('two commands in one batch, crash before the confirmation: each ran exactly once', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const u = { update_id: k.world.nextUpdateId + 1 }; // the second of the two
    const kill = k.killWhen(confirms(u));
    k.world.say('/set buy 0.2');
    k.world.say(`/sell ${k.mints[0]}`); // by address: sells at once
    await kill;
    assert.equal(k.sent(/SOLD/).length, 1, 'COIN1 was sold before the crash');
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'set'), [1]);
    assert.deepEqual(runsOf(k, 'sell'), [1]);
    assert.deepEqual(k.openCoins(), ['COIN2']);
  });
});

test('R3 (real kill): /resume typed and Pause tapped in one batch, crash before the confirmation: still paused', async () => {
  await withWorld({ paused: true }, async (k) => {
    await k.start();
    const tap = { update_id: k.world.nextUpdateId + 1 }; // the tap, after the typed /resume
    const kill = k.killWhen(confirms(tap));
    k.world.say('/resume');
    k.world.tap('pause:1', 1); // your last action
    await kill;
    assert.deepEqual(runsOf(k, 'pause:1'), [1], 'the tap was handled before the crash');
    await k.start();
    await sleep(SETTLE);
    assert.equal(k.state().paused, true);
    assert.deepEqual(runsOf(k, 'resume'), [1]);
  });
});

// ------------------------------------------------------------------ interrupted commands (Stage B)

test('interrupted "/sell ADDRESS" (killed at "⏳ Selling…"): not run again; the report names COIN1 as still open', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Selling/));
    k.world.say(`/sell ${k.mints[0]}`);
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1], 'not run again');
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2'], 'nothing sold');
    assert.ok(reported(k, 'COIN1', 'still open'));
    assert.equal(k.sent(/I restarted while/).length, 1, 'told once');
  });
});

test('interrupted /status (killed at its reply): shown again after the restart, no warning', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Mode:/));
    k.world.say('/status');
    await kill;
    await k.start();
    await waitFor(() => runsOf(k, 'status').length === 2, { what: '/status shown again' });
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'status'), [1, 2]);
    assert.equal(k.sent(/restarted while/).length, 0);
  });
});

test('interrupted button tap (Pause, killed at its screen update): not run again, and you are told', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen((area, method) => area === 'telegram' && (method === 'editMessageText' || method === 'editMessageReplyMarkup'));
    k.world.tap('pause:1', 1);
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'pause:1'), [1]);
    assert.equal(k.sent(/restarted while I was handling a button you tapped/).length, 1);
  });
});

test('if the bot cannot save, a view (/status) is still shown', async () => {
  await withWorld({ failSavesFrom: 'status' }, async (k) => {
    await k.start();
    k.world.say('/status');
    await waitFor(() => k.sent(/Mode:/).length, { what: 'status shown' });
    assert.equal(k.sent(/couldn't save/).length, 0);
  });
});

// ------------------------------------------------------------------ messages sent while the bot was off

test('bot off: /resume typed, then Pause tapped: the earlier /resume is not run, and you are asked', async () => {
  await withWorld({ paused: true }, async (k) => {
    k.world.say('/resume');
    k.world.tap('pause:1', 1);
    await k.start();
    await sleep(SETTLE);
    assert.equal(k.state().paused, true, 'not buying against your last choice');
    assert.deepEqual(runsOf(k, 'resume'), []);
    assert.ok(k.sent(/paused/i).some((m) => /\/resume/.test(m.text)), 'a message mentions the /resume that was not run');
  });
});

test('bot off: /live CONFIRM typed, then "Back to practice" tapped: /live CONFIRM is not run', async () => {
  await withWorld({}, async (k) => {
    k.world.say('/live CONFIRM');
    k.world.tap('mode:p', 1);
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'live'), []);
    assert.ok(k.sent(/live/i).some((m) => /CONFIRM/.test(m.text)), 'a message mentions it');
  });
});

test('interrupted /set buy 0.2, then /set buy 0.3 sent while the bot was off: only the later one counts', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen((area, method) => area === 'telegram' && method === 'sendMessage' && k.started('set').length > 0);
    k.world.say('/set buy 0.2');
    await kill;
    k.world.say('/set buy 0.3');
    await k.start();
    await sleep(SETTLE);
    assert.equal(k.state().overrides?.buySol, 0.3);
    assert.deepEqual(k.started('set').filter((s) => s.run === 2).map((s) => s.args), ['buy 0.3'], 'the interrupted 0.2 is not run again');
  });
});

test('Telegram update numbers restart lower after a long silence: new commands still run after a restart', async () => {
  await withWorld({}, async (k) => {
    k.world.nextUpdateId = 50_000;
    await k.start();
    k.world.say('/pause');
    await waitFor(() => k.state().paused === true, { what: 'paused' });
    await sleep(600);
    await k.stop();
    k.world.nextUpdateId = 7; // "chosen randomly instead of sequentially" after a week without updates
    k.world.say('/resume');
    await k.start();
    await waitFor(() => k.state().paused === false, { what: '/resume ran', timeoutMs: 5000 });
  });
});

// ------------------------------------------------------------------ failures inside the bot

test('if the bot cannot save when "/sell 1" arrives: refused with a message, no question, nothing sold', async () => {
  await withWorld({ positions: 2, failSavesFrom: 'sell' }, async (k) => {
    await k.start();
    k.world.say('/sell 1');
    await waitFor(() => k.sent(/couldn't save to disk, so I didn't run <code>\/sell 1<\/code>/).length, { what: 'refusal' });
    await sleep(800);
    assert.equal(k.sent(/Sell \$COIN1\?/).length, 0, 'no question');
    assert.equal(k.sent(/SOLD/).length, 0, 'no sale');
  });
});

test('if the coin addresses cannot be saved when you tap Yes: the sale is refused, nothing sold', async () => {
  await withWorld(
    { positions: 2, failSavesDuring: 'sc!' },
    async (k) => {
      await k.start();
      const { ask, yes } = await askSell(k);
      await sleep(400); // the question is saved
      k.world.tap(yes, ask.id);
      await waitFor(() => k.sent(/couldn't save to disk, so I didn't sell \$COIN1 \(<code>/).length, { what: 'refusal naming COIN1' });
      await sleep(800);
      assert.equal(k.sent(/Selling|SOLD/).length, 0, 'no sale started');
      assert.deepEqual(k.records().filter((r) => r.kind === 'start' && r.cmd.startsWith('sc!')).length, 1);
      assert.ok(k.alive(), 'the bot keeps running');
    },
  );
});

test('if the bot cannot save when your Yes tap arrives: refused with a message, nothing sold', async () => {
  await withWorld(
    { positions: 2, failSavesFrom: 'sc!' },
    async (k) => {
      await k.start();
      const { ask, yes } = await askSell(k);
      await sleep(400);
      k.world.tap(yes, ask.id);
      await waitFor(() => k.sent(/couldn't save to disk, so I didn't handle the button you tapped/).length, { what: 'refusal' });
      await sleep(800);
      assert.equal(k.sent(/Selling|SOLD/).length, 0);
      assert.ok(k.alive(), 'the bot keeps running');
    },
  );
});

// R2 (accepted design, deliberate change): a failed background save no longer stops the bot as in
// v4.7.0. It tells you, stops copying new buys, keeps the sale going and keeps retrying. The safety
// checks of the old test stay: the sale runs once, it is not repeated after a restart (the disk
// never recorded it, so the report still says COIN1 is open), and COIN2 is untouched.
test('the disk breaks once the sale has started: the bot keeps running and tells you (R2); after a kill and restart it is not sold again and the report names COIN1', async () => {
  await withWorld(
    { positions: 2, failSavesAtSell: true },
    async (k) => {
      await k.start();
      const { ask, yes } = await askSell(k);
      await sleep(400);
      k.world.tap(yes, ask.id);
      await waitFor(() => k.sent(/I can't save to disk/).length, { what: 'the save-failure notice', timeoutMs: 10_000 });
      assert.ok(k.sent(/not copying new buys/).length, 'buys stop; sells and exits continue');
      await sleep(800);
      assert.ok(k.alive(), 'the bot keeps running (R2)');
      assert.deepEqual(sellTaps(k), [1], 'the sale ran once');
      await k.kill(); // the disk is still broken: nothing about the sale reached it
      await k.start(); // the disk works again
      await sleep(SETTLE);
      assert.deepEqual(sellTaps(k), [1], 'not run again');
      assert.ok(k.openCoins().includes('COIN2'), 'COIN2 untouched');
      assert.ok(reported(k, 'COIN1', 'still open'), 'the sale was never saved, so COIN1 is still open on disk');
    },
  );
});

test('a message to the AI, crash before its confirmation: the AI is not asked again', async () => {
  const ai = await fakeAiServer();
  try {
    await withWorld({ ai }, async (k) => {
      await k.start();
      const u = { update_id: k.world.nextUpdateId };
      const kill = k.killWhen(confirms(u));
      k.world.say('how am I doing?');
      await kill;
      assert.equal(ai.requests.length, 1, 'the AI was asked before the crash');
      await k.start();
      await sleep(SETTLE);
      assert.equal(ai.requests.length, 1, 'asked once');
    });
  } finally {
    ai.close();
  }
});

test('window closed (save and stop) at "⏳ Selling…": not sold again; the report names COIN1 as still open', { skip: process.platform === 'win32' && 'Windows has no graceful SIGTERM for child processes' }, async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const { ask, yes } = await askSell(k);
    const kill = k.killWhen(sends(/Selling/), { signal: 'SIGTERM' });
    k.world.tap(yes, ask.id);
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(sellTaps(k), [1]);
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2']);
    assert.ok(reported(k, 'COIN1', 'still open'));
  });
});

// ------------------------------------------------------------------ Stage D: interrupted safety commands, the outbox

test('interrupted /pause (killed at its reply), nothing newer → after the restart it is re-applied: paused, and you are told', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Status/));
    k.world.say('/pause');
    await kill;
    await k.start();
    await waitFor(() => k.state().paused === true, { what: 'paused' });
    await sleep(SETTLE);
    assert.ok(k.sent(/I restarted while running <code>\/pause<\/code> \(\d\d:\d\d\), so I ran it again/).length);
  });
});

test('interrupted /pause, then /resume sent while the bot was down → the newer choice wins: buying', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Status/));
    k.world.say('/pause');
    await kill;
    k.world.say('/resume');
    await k.start();
    await sleep(SETTLE);
    assert.equal(k.state().paused, false);
    assert.deepEqual(runsOf(k, 'pause'), [1], '/pause not run again');
    assert.deepEqual(runsOf(k, 'resume'), [2]);
  });
});

test('interrupted /pause, then Resume tapped while the bot was down → to be safe, paused, and you are told why', async () => {
  await withWorld({}, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Status/));
    k.world.say('/pause');
    await kill;
    k.world.tap('pause:0', 1);
    await k.start();
    await sleep(SETTLE);
    assert.equal(k.state().paused, true);
    assert.ok(k.sent(/You chose ▶️ Resume buys after it, but I can't confirm that/).length);
  });
});

test('outbox: the bot dies after Telegram took a notice but before it was marked sent → sent again, marked as a possible repeat', async () => {
  await withWorld({ paused: true }, async (k) => {
    k.world.say('/resume');
    k.world.tap('pause:1', 1);
    const kill = k.killWhen(sends(/While I was off, you tapped/), { deliverFirst: true });
    await k.start().catch(() => {}); // it may die before it reports itself ready
    await kill;
    await k.start();
    await waitFor(() => k.sent(/While I was off, you tapped/).length === 2, { what: 'sent again' });
    const [first, again] = k.sent(/While I was off, you tapped/);
    assert.doesNotMatch(first.text, /may have sent this already/);
    assert.match(again.text, /^<i>\(I may have sent this already.\)<\/i>\n/);
    assert.equal(k.state().paused, true, 'the plan was not run a second time');
    assert.deepEqual(runsOf(k, 'resume'), []);
  });
});

test('outbox: the bot dies before Telegram got the notice → it is delivered after the restart (marked, as the bot cannot know)', async () => {
  await withWorld({ paused: true }, async (k) => {
    k.world.say('/resume');
    k.world.tap('pause:1', 1);
    const kill = k.killWhen(sends(/While I was off, you tapped/));
    await k.start().catch(() => {});
    await kill;
    assert.equal(k.sent(/While I was off, you tapped/).length, 0, 'not delivered before the crash');
    await k.start();
    await waitFor(() => k.sent(/While I was off, you tapped/).length === 1, { what: 'delivered after the restart' });
    assert.match(k.sent(/While I was off, you tapped/)[0].text, /may have sent this already/);
  });
});

// ------------------------------------------------------------------ Stage F fix: money commands right before a restart

for (const ageSec of [0, 1]) {
  test(`regression (Stage F): money commands sent ${ageSec} s before an immediate restart are never run, only asked about again`, async () => {
    await withWorld({ positions: 2 }, async (k) => {
      await k.start();
      await k.kill(); // the bot is down
      k.world.say(`/sell ${k.mints[0]}`, undefined, {}, { ageSec });
      k.world.say('/sell all', undefined, {}, { ageSec });
      k.world.say('/live CONFIRM', undefined, {}, { ageSec });
      await k.start(); // restarted at once: their times are within the old 2-second slack
      await waitFor(() => k.world.updates.length === 0, { what: 'backlog handled' });
      await sleep(SETTLE);
      assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2'], 'nothing sold');
      assert.ok(k.sent(/You sent this sale while I was off, so I haven't sold anything yet/).length, '/sell ADDRESS asks again');
      assert.ok(k.sent(/You sent <code>\/sell all<\/code> while I was off, so I haven't sold anything/).length, '/sell all asks again');
      assert.ok(k.sent(/so I didn't switch to live/).length, '/live CONFIRM asks again');
      assert.equal(k.sent(/Live mode is ON/).length, 0);
    });
  });
}
