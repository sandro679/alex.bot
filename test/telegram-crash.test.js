// Crash tests for Telegram commands (R1–R3 remediation): the bot runs as a real separate process and
// is killed hard (SIGKILL) at chosen moments, then started again on the same folder.
//
// Tests marked todo describe the required behaviour that a later stage implements (named in the
// mark). They run and report but do not fail the suite until their stage removes the mark.
// Tests without a mark already hold for v4.7.0 and must keep holding.
// Practice mode, an empty fake bot wallet and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crashWorld, confirms, sends, sleep } from './crashkit.js';
import { fakeAiServer } from './fakeai.js';
import { waitFor } from './helpers.js';

const SETTLE = 1500; // after a restart: time to handle the backlog
const runsOf = (k, cmd) => k.started(cmd).map((s) => s.run);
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

test('crash before a money command starts ("⏳ Selling…" never answered): it is not run again automatically, and you are told', { todo: 'Stage C' }, async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Selling/));
    k.world.say('/sell 1');
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1], '/sell 1 not run again');
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2'], 'nothing sold');
    assert.ok(k.sent(/restart/i).some((m) => m.text.includes('COIN1')), 'a message names COIN1 and says what happened');
  });
});

test('crash during the sell (at its Jupiter request): not run again, no other coin sold, you are told', { todo: 'Stage C' }, async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen((area, method, q) => area === 'jupiter' && q.inputMint === k.mints[0] && k.sent(/Selling/).length > 0);
    k.world.say('/sell 1');
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1], '/sell 1 not run again');
    assert.ok(k.openCoins().includes('COIN2'), 'COIN2 untouched');
    assert.ok(k.sent(/restart/i).some((m) => m.text.includes('COIN1')), 'a message names COIN1');
  });
});

test('crash right after the sale (at its "SOLD" message): not run again, no other coin sold, you are told', { todo: 'Stage C' }, async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/SOLD/));
    k.world.say('/sell 1');
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1], '/sell 1 not run again');
    assert.ok(k.openCoins().includes('COIN2'), 'COIN2 untouched');
    assert.ok(k.sent(/restart/i).some((m) => m.text.includes('COIN1')), 'a message names COIN1');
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

test('R2 (real kill): crash after /sell 1 finished, before its confirmation: COIN2 is never sold', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const u = { update_id: k.world.nextUpdateId }; // the update /sell 1 is about to get
    const kill = k.killWhen(confirms(u));
    k.world.say('/sell 1');
    await kill;
    assert.equal(k.sent(/SOLD/).length, 1, 'COIN1 was sold before the crash');
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1]);
    assert.deepEqual(k.openCoins(), ['COIN2']);
  });
});

test('two commands in one batch, crash before the confirmation: each ran exactly once', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const u = { update_id: k.world.nextUpdateId + 1 }; // the second of the two
    const kill = k.killWhen(confirms(u));
    k.world.say('/set buy 0.2');
    k.world.say('/sell 1');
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

test('interrupted /sell 1 (killed at "⏳ Selling…"): not run again after the restart, and you are told it was interrupted', async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Selling/));
    k.world.say('/sell 1');
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1], 'not run again');
    assert.deepEqual(k.openCoins(), ['COIN1', 'COIN2'], 'nothing sold');
    assert.equal(k.sent(/restarted while I was running <code>\/sell 1<\/code>/).length, 1, 'you are told, once');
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

test('bot off: /resume typed, then Pause tapped: the earlier /resume is not run, and you are asked', { todo: 'Stage D' }, async () => {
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

test('bot off: /live CONFIRM typed, then "Back to practice" tapped: /live CONFIRM is not run', { todo: 'Stage D' }, async () => {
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

test('if the bot cannot save, /sell is refused with a message and nothing is sold', async () => {
  await withWorld({ positions: 2, failSavesFrom: 'sell' }, async (k) => {
    await k.start();
    k.world.say('/sell 1');
    await sleep(2500);
    assert.equal(k.sent(/SOLD/).length, 0, 'no sale');
    assert.ok(k.sent(/save/i).length, 'a message says it could not save, so nothing was done');
  });
});

test('the disk breaks in the middle of /sell 1: the bot stops (as in v4.7.0), and after the restart /sell 1 is not run again', async () => {
  await withWorld(
    { positions: 2, failSavesDuring: 'sell' },
    async (k) => {
      await k.start();
      k.world.say('/sell 1');
      await waitFor(() => !k.alive(), { what: 'the bot stops on the failed background save', timeoutMs: 10_000 });
      await k.start(); // the disk works again
      await sleep(SETTLE);
      assert.deepEqual(runsOf(k, 'sell'), [1], 'not run again');
      assert.ok(k.openCoins().includes('COIN2'), 'COIN2 untouched');
      assert.equal(k.sent(/restarted while I was running <code>\/sell 1<\/code>/).length, 1, 'you are told');
    },
    { expectCrash: /test fault: disk write failed/ },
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

test('window closed (save and stop) while "⏳ Selling…" is unanswered: not run again automatically, you are told', { todo: 'Stage C', skip: process.platform === 'win32' && 'Windows has no graceful SIGTERM for child processes' }, async () => {
  await withWorld({ positions: 2 }, async (k) => {
    await k.start();
    const kill = k.killWhen(sends(/Selling/), { signal: 'SIGTERM' });
    k.world.say('/sell 1');
    await kill;
    await k.start();
    await sleep(SETTLE);
    assert.deepEqual(runsOf(k, 'sell'), [1]);
    assert.ok(k.openCoins().includes('COIN2'));
    assert.ok(k.sent(/restart/i).some((m) => m.text.includes('COIN1')));
  });
});
