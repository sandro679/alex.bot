// v4.9.0 RugCheck client (src/rugcheck.js): asks once per coin per 5 minutes, never throws, and every
// failure (timeout, error status, junk) gives null, which the rug shield treats as "unavailable".
// A fake fetch only: tests never reach the internet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RugCheck, RUGCHECK_BASE } from '../src/rugcheck.js';
import { randomAddress, quietLog } from './helpers.js';

function fakeFetch(answer) {
  const calls = [];
  const f = async (service, url, opts) => {
    calls.push({ service, url, opts });
    return typeof answer === 'function' ? answer(url, opts) : answer;
  };
  f.calls = calls;
  return f;
}
const ok = (body) => ({ ok: true, status: 200, json: async () => body });

test('RC1 the summary is fetched from RugCheck for the coin, then kept for 5 minutes', async () => {
  let clock = 0;
  const body = { score_normalised: 14, risks: [{ name: 'Low amount of LP Providers', level: 'warn' }] };
  const f = fakeFetch(ok(body));
  const rc = new RugCheck({ fetchImpl: f, now: () => clock, log: quietLog });
  const mint = randomAddress();
  assert.deepEqual(await rc.summary(mint), body);
  assert.equal(f.calls[0].service, 'RugCheck');
  assert.equal(f.calls[0].url, `${RUGCHECK_BASE}/${mint}/report/summary`);
  assert.ok(f.calls[0].opts.signal, 'with a time limit');
  clock += 4 * 60_000;
  await rc.summary(mint);
  assert.equal(f.calls.length, 1, 'reused within 5 minutes');
  clock += 2 * 60_000;
  await rc.summary(mint);
  assert.equal(f.calls.length, 2, 'asked again after 5 minutes');
  assert.deepEqual(rc.stats, { asked: 2, answered: 2, failed: 0 });
});

test('RC2 failures give null and never throw: network error, error status, junk, no risk list; a bad address is not even asked', async () => {
  const mint = randomAddress();
  for (const answer of [
    () => {
      throw new Error("RugCheck didn't answer (it took too long to answer)");
    },
    { ok: false, status: 429, json: async () => ({}) },
    { ok: true, status: 200, json: async () => JSON.parse('not json') },
    ok({ score: 1 }),
    ok(null),
  ]) {
    const rc = new RugCheck({ fetchImpl: fakeFetch(answer), log: quietLog });
    assert.equal(await rc.summary(mint), null);
    assert.equal(rc.stats.failed, 1);
  }
  const f = fakeFetch(ok({ risks: [] }));
  const rc = new RugCheck({ fetchImpl: f, log: quietLog });
  assert.equal(await rc.summary('../../etc/passwd'), null);
  assert.equal(await rc.summary(42), null);
  assert.equal(f.calls.length, 0);
});

test('RC3 a slow RugCheck is cut off at the time limit (2.5 s by default)', async () => {
  const f = fakeFetch((url, opts) => new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))));
  const rc = new RugCheck({ fetchImpl: f, timeoutMs: 50, log: quietLog });
  const t0 = Date.now();
  assert.equal(await rc.summary(randomAddress()), null);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(new RugCheck({ fetchImpl: f }).timeoutMs, 2500);
});
