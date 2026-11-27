// R1.2 (L1 + L10), whole app in a separate process (crash kit): every start is in practice, whatever
// was saved; positions are kept exactly; the startup notice goes through the durable outbox, survives
// crashes, and repeated restarts don't produce misleading duplicates. Saved live modes come only from
// prepared state files; the bot itself never goes live (the no-live tripwire is in every process).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crashWorld, sends, sleep } from './crashkit.js';
import { randomAddress, waitFor } from './helpers.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pos = (symbol, extra = {}) => {
  const mint = randomAddress();
  // source 'nobody' (not a copied wallet): nothing sells these during the test, so they can be compared exactly.
  return [mint, { mint, symbol, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.13, realizedSol: 0.01, source: 'nobody', openedAt: Date.now() - 600_000, buyTx: `prepared_${symbol}`, boughtSol: 0.1, ladderDone: symbol.endsWith('2'), ...extra }];
};
function prepared({ mode = 'live', live = 2, practice = 1, extra = {} } = {}) {
  return {
    mode,
    paused: false,
    positions: {
      live: Object.fromEntries(Array.from({ length: live }, (_, i) => pos(`LIVE${i + 1}`))),
      practice: Object.fromEntries(Array.from({ length: practice }, (_, i) => pos(`PRAC${i + 1}`))),
    },
    ...extra,
  };
}
const startups = (k) => k.sent(/Bot started/);
const records = (k, kind) => k.records().filter((r) => r.kind === kind);

test('saved mode practice: starts in practice; the notice shows the counts and nothing about live', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ mode: 'practice', live: 0, practice: 2 }));
    await k.start();
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    const text = startups(k)[0].text;
    assert.match(text, /Positions: 2 practice · 0 live/);
    assert.doesNotMatch(text, /live mode|still managed/);
    assert.equal(k.state().mode, 'practice');
    assert.equal(k.state().telegram.startup.deliveredAt > 0, true);
  } finally {
    await k.close();
  }
});

test('saved mode live: practice in memory AND on disk at once; live and practice positions kept exactly; notice says so', async () => {
  const k = await crashWorld({ standIns: true });
  try {
    const before = prepared({ live: 2, practice: 1 });
    k.writeState(before);
    await k.start();
    const s = k.state();
    assert.equal(s.mode, 'practice', 'the switch is on disk');
    assert.deepEqual(s.positions, before.positions, 'every position, with every field, unchanged');
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    const text = startups(k)[0].text;
    assert.match(text, /🧪 PRACTICE/);
    assert.match(text, /Before this restart you were in 💰 live mode/);
    assert.match(text, /Positions: 1 practice · 2 live/);
    assert.match(text, /Your 2 live positions are still managed with real money/);
    assert.deepEqual(records(k, 'liveSwap'), [], 'nothing live happened');
    assert.deepEqual(records(k, 'setMode'), [], 'nothing asked for live');
  } finally {
    await k.close();
  }
});

test('an unreadable saved mode: practice, with a warning', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ mode: 'LIVE', live: 1, practice: 0 }));
    await k.start();
    assert.equal(k.state().mode, 'practice');
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    assert.match(startups(k)[0].text, /The saved mode was not readable \(LIVE\), so I started in practice/);
  } finally {
    await k.close();
  }
});

test('if the startup save fails: practice in memory, the notice says it was NOT saved, and nothing claims it was', async () => {
  const k = await crashWorld({ failSavesAtStart: true, standIns: true });
  try {
    k.writeState(prepared({ live: 1, practice: 0 }));
    await k.start();
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    const text = startups(k)[0].text;
    assert.match(text, /couldn't save to disk at startup, so the switch to practice is NOT saved yet/);
    assert.match(text, /Before this restart you were in 💰 live mode/);
    assert.equal(k.state().mode, 'live', 'the disk was not written (the next start switches again)');
    assert.deepEqual(records(k, 'liveSwap'), []);
  } finally {
    await k.close();
  }
});

test('a crash before the notice was delivered: after the restart, exactly one notice, still saying it was live', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ live: 1, practice: 0 }));
    const killed = k.killWhen(sends(/Bot started/));
    await Promise.allSettled([k.start()]);
    await killed;
    const saved = k.state();
    assert.equal(saved.mode, 'practice', 'the switch was saved before sending');
    assert.equal(saved.telegram.outbox.filter((i) => i.kind === 'startup').length, 1, 'and so was the notice');
    assert.equal(startups(k).length, 0);
    await k.start();
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    await sleep(500);
    assert.equal(startups(k).length, 1, 'one notice, not two');
    assert.match(startups(k)[0].text, /Started 2 times since/);
    assert.match(startups(k)[0].text, /Before this restart you were in 💰 live mode/);
  } finally {
    await k.close();
  }
});

test('a crash after Telegram took the notice (unconfirmed): one more message, which says it replaces the earlier one', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ live: 1, practice: 0 }));
    const killed = k.killWhen(sends(/Bot started/), { deliverFirst: true });
    await Promise.allSettled([k.start()]);
    await killed;
    assert.equal(startups(k).length, 1);
    await k.start();
    await waitFor(() => startups(k).length === 2, { what: 'second notice' });
    await sleep(500);
    assert.equal(startups(k).length, 2);
    assert.match(startups(k)[1].text, /This replaces a start message that may already have reached you/);
    assert.doesNotMatch(startups(k)[1].text, /I may have sent this already/);
  } finally {
    await k.close();
  }
});

test('Telegram unreachable for 5 starts: one notice when it is back ("Started 6 times"), not six', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ live: 1, practice: 0 }));
    let down = true;
    const failNotice = sends(/Bot started/);
    k.world.intercept = async (area, method, body) => (down && failNotice(area, method, body) ? { status: 502, body: { ok: false, description: 'Bad Gateway' } } : undefined);
    for (let i = 0; i < 5; i++) {
      await k.start();
      await sleep(300);
      await k.stop();
    }
    assert.equal(startups(k).length, 0);
    const box = k.state().telegram.outbox.filter((x) => x.kind === 'startup');
    assert.equal(box.length, 1, 'one waiting notice');
    assert.equal(k.state().telegram.startup.deliveredAt, null, 'not counted as delivered');
    down = false;
    await k.start();
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    await sleep(500);
    assert.equal(startups(k).length, 1);
    assert.match(startups(k)[0].text, /Started 6 times since/);
    assert.match(startups(k)[0].text, /Before this restart you were in 💰 live mode/, 'the first start was from live');
  } finally {
    await k.close();
  }
});

test('quick identical restarts: no repeated notice; a restart from live inside the window is reported at once; the summary comes when the window ends', async () => {
  const k = await crashWorld();
  try {
    k.writeState(prepared({ mode: 'practice', live: 1, practice: 0 }));
    await k.start(); // the first start creates the bot wallet: an important fact, reported
    await waitFor(() => startups(k).length === 1, { what: 'first notice' });
    await k.stop();
    await k.start(); // facts changed (no new wallet this time): reported too
    await waitFor(() => startups(k).length === 2, { what: 'second notice' });
    await waitFor(() => k.state().telegram.startup?.delivered, { what: 'delivery recorded' });
    await k.stop();
    await k.start(); // nothing changed, inside the 10-minute window
    await sleep(1500);
    assert.equal(startups(k).length, 2, 'no repeated full notice');
    assert.equal(k.state().telegram.startup.quiet.count, 1);
    await k.stop();

    // A restart from live inside the window: reported at once, with the held-back restart counted in.
    const s = k.state();
    s.mode = 'live';
    k.writeState(s);
    await k.start();
    await waitFor(() => startups(k).length === 3, { what: 'notice after a restart from live' });
    assert.match(startups(k)[2].text, /Before this restart you were in 💰 live mode/);
    assert.match(startups(k)[2].text, /Started 2 times since/);
    await waitFor(() => k.state().telegram.startup?.deliveredAt, { what: 'delivery recorded' });
    await k.stop();

    await k.start(); // no longer "from live": a change, reported
    await waitFor(() => startups(k).length === 4, { what: 'fourth notice' });
    await waitFor(() => k.state().telegram.startup?.deliveredAt, { what: 'delivery recorded' });
    await k.stop();

    // Identical now, with the window ending 2.5 s after the start: held back, then the summary.
    const t = k.state();
    t.telegram.startup.delivered.at = Date.now() - 10 * 60_000 + 2500;
    k.writeState(t);
    await k.start();
    await sleep(800);
    assert.equal(startups(k).length, 4, 'held back');
    await waitFor(() => k.sent(/I restarted 1 more time since/).length === 1, { what: 'quiet summary', timeoutMs: 10_000 });
    assert.equal(startups(k).length, 4);
  } finally {
    await k.close();
  }
});

test('after a restart from live, new live buys need a fresh, explicit confirmation (stand-in records the request)', async () => {
  const k = await crashWorld({ standIns: true });
  try {
    k.writeState(prepared({ live: 1, practice: 0 }));
    k.world.lamports = 2_000_000_000; // a number in the fake RPC, so the "enough SOL" check passes
    await k.start();
    await waitFor(() => startups(k).length === 1, { what: 'startup notice' });
    // A 💰 tap made while the bot was off is not run.
    await k.stop();
    k.world.tap('live!', startups(k)[0].id);
    await k.start();
    await sleep(800);
    assert.deepEqual(records(k, 'setMode'), [], 'a tap from before the start never switches');
    // /live alone shows the checklist; only /live CONFIRM asks for the switch.
    const n = k.world.sent.length;
    k.world.say('/live');
    await waitFor(() => k.world.sent.length > n, { what: '/live answer' });
    await sleep(300);
    assert.deepEqual(records(k, 'setMode'), []);
    k.world.say('/live CONFIRM');
    await waitFor(() => records(k, 'setMode').length === 1, { what: 'the confirmed request' });
    assert.deepEqual(records(k, 'setMode').map((r) => r.m), ['live']);
    assert.equal(k.state().mode, 'practice', 'the stand-in refused it: the bot never went live');
  } finally {
    await k.close();
  }
});

test('code: exactly three places can switch to live, each behind an explicit confirmation; startup only ever sets practice', () => {
  const sites = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js'))) {
    const lines = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8').split('\n');
    lines.forEach((l, i) => /setMode\('live'\)/.test(l) && sites.push({ f, i, ctx: lines.slice(Math.max(0, i - 25), i + 1).join('\n') }));
  }
  assert.equal(sites.length, 3, JSON.stringify(sites.map((s) => `${s.f}:${s.i + 1}`)));
  for (const s of sites) assert.match(s.ctx, /liveCheck/, `${s.f}:${s.i + 1} checks the wallet first`);
  assert.ok(sites.some((s) => s.f === 'commands.js' && /'live!'/.test(s.ctx)), 'the 💰 tap');
  assert.ok(sites.some((s) => s.f === 'commands.js' && /CONFIRM/.test(s.ctx)), '/live CONFIRM');
  assert.ok(sites.some((s) => s.f === 'dashboard.js' && /confirm/.test(s.ctx)), 'the dashboard with confirm');
  const startup = fs.readFileSync(path.join(ROOT, 'src', 'startup.js'), 'utf8');
  assert.match(startup, /data\.mode = 'practice';/);
  assert.doesNotMatch(startup, /mode = 'live'|setMode/);
});
