// The watchdog: feed down for minutes, feed back, and the PC waking up from sleep.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Watchdog } from '../src/watchdog.js';
import { quietLog } from './helpers.js';

function setup() {
  let now = 1_000_000;
  const stream = new EventEmitter();
  stream.open = true;
  stream.isOpen = () => stream.open;
  const sent = [];
  let reconciled = 0;
  const dog = new Watchdog({ stream, notify: async (t) => sent.push(t), reconcile: async () => reconciled++, log: quietLog, now: () => now, tickMs: 60_000_000 });
  dog.start();
  const at = (ms) => (now = ms);
  return { dog, stream, sent, at, get now() { return now; }, reconciled: () => reconciled };
}

test('watchdog: a short blip is ignored; a 3-minute outage is reported once, and its end too', async () => {
  const w = setup();
  try {
    const t0 = w.now;
    // 1 minute blip: nothing.
    w.stream.open = false;
    w.stream.emit('close');
    w.at(t0 + 30_000);
    await w.dog.tick();
    w.stream.open = true;
    w.stream.emit('open');
    await new Promise((r) => setImmediate(r));
    assert.equal(w.sent.length, 0);

    // Real outage.
    const t1 = t0 + 60_000;
    w.at(t1);
    await w.dog.tick();
    w.stream.open = false;
    w.stream.emit('close');
    for (const m of [1, 2]) {
      w.at(t1 + m * 60_000);
      await w.dog.tick();
    }
    assert.equal(w.sent.length, 0, 'not yet');
    w.at(t1 + 3 * 60_000);
    await w.dog.tick();
    w.at(t1 + 3.5 * 60_000);
    await w.dog.tick();
    assert.equal(w.sent.length, 1, 'reported once');
    assert.match(w.sent[0], /lost the live feed for 3 minutes/);

    w.at(t1 + 7 * 60_000);
    w.stream.open = true;
    w.stream.emit('open');
    await new Promise((r) => setImmediate(r));
    assert.equal(w.sent.length, 2);
    assert.match(w.sent[1], /live feed is back<\/b> after about 7 minutes/);
    assert.equal(w.reconciled(), 1, 'checked for missed sells');
  } finally {
    w.dog.stop();
  }
});

test('watchdog: after the PC sleeps, it says how long and checks for missed sells', async () => {
  const w = setup();
  try {
    w.at(w.now + 30_000);
    await w.dog.tick();
    assert.equal(w.sent.length, 0);
    w.at(w.now + 47 * 60_000); // the laptop lid was closed
    await w.dog.tick();
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0], /asleep or frozen for about 47 minutes/);
    assert.equal(w.reconciled(), 1);
    assert.equal(w.stream.listenerCount('open'), 1);
  } finally {
    w.dog.stop();
    assert.equal(w.stream.listenerCount('open'), 0, 'stop() removes its listeners');
  }
});
