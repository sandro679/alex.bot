// Random crash test, rule 1 (seed 519, 1 Dec): an update must not be EXECUTED twice. When the bot
// only asks you to confirm again (a money command found waiting after a restart), that prompt is not
// an execution. Every genuine duplicate execution is still caught. Test kit only; the bot is unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rule1Runs } from './randomcrash-kit.js';
import { crashWorld, sleep } from './crashkit.js';
import { waitFor } from './helpers.js';

const A = 101, B = 202, C = 303; // process ids
let at = 0;
const r = (pid, kind, extra = {}) => ({ pid, at: ++at, kind, ...extra });
const run = (pid, u, cmd = 'sell', args = 'all', type = 'typed', risk = 'money') => r(pid, 'run', { u, type, cmd, args, risk });
const ask = (pid, u) => r(pid, 'ask', { u, cmd: 'sell', args: 'all' });
const ran = (pid, u) => r(pid, 'ran', { u });
const executed = (pid, u, cmd, args) => [run(pid, u, cmd, args), r(pid, 'start', { type: 'typed', cmd, args }), r(pid, 'handlerEnd', { u }), ran(pid, u)];

test('Q1 (seed 519): killed before the command started, then the bot asked again after the restart → no problem', () => {
  assert.deepEqual(rule1Runs([run(A, 1), run(B, 1), ask(B, 1), r(B, 'handlerEnd', { u: 1 }), ran(B, 1)]), []);
});

test('Q2 (regression): a genuine duplicate execution is still caught (finished, then executed again)', () => {
  const p = rule1Runs([...executed(A, 1, 'sell', 'all'), ...executed(B, 1, 'sell', 'all')]);
  assert.deepEqual(p, ['update 1 (typed sell all) ran 2 times although the first run finished']);
});

test('Q3 (regression): an interrupted money command executed again after the restart is still caught', () => {
  const p = rule1Runs([run(A, 1), r(A, 'start', { type: 'typed', cmd: 'sell', args: 'all' }), ...executed(B, 1, 'sell', 'all')]);
  assert.deepEqual(p, ['update 1 (typed sell all) ran 2 times']);
});

test('Q4 (regression): killed, asked again, then executed in a third process → caught (the prompt does not excuse it)', () => {
  const p = rule1Runs([run(A, 1), run(B, 1), ask(B, 1), ran(B, 1), ...executed(C, 1, 'sell', 'all')]);
  assert.deepEqual(p, ['update 1 (typed sell all) ran 2 times']);
});

test('Q5: asking again about a command that had already run is a problem', () => {
  const p = rule1Runs([...executed(A, 1, 'sell', 'all'), run(B, 1), ask(B, 1), ran(B, 1)]);
  assert.deepEqual(p, ['update 1 (typed sell all): asked again although it had already run']);
});

test('Q6: an "ask" from another process or another update does not turn a run into a prompt', () => {
  assert.deepEqual(rule1Runs([...executed(A, 1, 'sell', 'all'), run(B, 1), ask(C, 1), ran(B, 1)]), ['update 1 (typed sell all) ran 2 times although the first run finished']);
  assert.deepEqual(rule1Runs([...executed(A, 1, 'sell', 'all'), run(B, 1), ask(B, 2), ran(B, 1)]), ['update 1 (typed sell all) ran 2 times although the first run finished']);
});

test('Q7 (unchanged): an interrupted view or re-runnable command may run once more, not twice more', () => {
  const view = (pid) => run(pid, 5, 'status', '', 'typed', 'view');
  assert.deepEqual(rule1Runs([view(A), view(B), ran(B, 5)]), []);
  assert.equal(rule1Runs([view(A), view(B), view(C), ran(C, 5)]).length, 1);
  assert.deepEqual(rule1Runs([run(A, 6, 'pause', ''), run(B, 6, 'pause', ''), ran(B, 6)]), [], '/pause is re-runnable');
});

// ---- 'begun' (8 Dec, seed 4 on Windows): the kit's 'run' comes a moment before the command log saved
// "started". Records from the child now include 'begun' when the command itself starts.
const begun = (pid, u) => r(pid, 'begun', { u });
const executedB = (pid, u, cmd, args) => [run(pid, u, cmd, args), begun(pid, u), r(pid, 'start', { type: 'typed', cmd, args }), r(pid, 'handlerEnd', { u }), ran(pid, u)];

test('Q9 (seed 4, Windows): killed after the update reached the bot but before the command began, then run once after the restart → no problem', () => {
  assert.deepEqual(rule1Runs([run(A, 2, 'sell', '2'), ...executedB(B, 2, 'sell', '2')]), []);
});

test('Q10 (regression, with begun): every genuine duplicate is still caught', () => {
  assert.deepEqual(rule1Runs([...executedB(A, 1, 'sell', 'all'), ...executedB(B, 1, 'sell', 'all')]), ['update 1 (typed sell all) ran 2 times although the first run finished'], 'finished, then executed again');
  assert.deepEqual(rule1Runs([run(A, 1), begun(A, 1), ...executedB(B, 1, 'sell', 'all')]), ['update 1 (typed sell all) ran 2 times'], 'begun and killed, then executed again');
  assert.deepEqual(rule1Runs([run(A, 1), begun(A, 1), run(B, 1), begun(B, 1), ask(B, 1), ran(B, 1), ...executedB(C, 1, 'sell', 'all')]), ['update 1 (typed sell all) ran 2 times'], 'asked, then executed in a third process');
  assert.deepEqual(rule1Runs([...executedB(A, 1, 'sell', 'all'), run(B, 1), begun(B, 1), ask(B, 1), ran(B, 1)]), ['update 1 (typed sell all): asked again although it had already run']);
  const view = (pid) => [run(pid, 5, 'status', '', 'typed', 'view'), begun(pid, 5)];
  assert.equal(rule1Runs([...view(A), ...view(B), ...view(C), ran(C, 5)]).length, 1, 'a view command may run once more, not twice more');
});

test('Q11 (with begun): a run that never began does not hide a real duplicate of the runs that did', () => {
  assert.deepEqual(rule1Runs([run(A, 3, 'sell', '1'), ...executedB(B, 3, 'sell', '1'), run(C, 3, 'sell', '1'), begun(C, 3), ran(C, 3)]), ['update 3 (typed sell 1) ran 2 times although the first run finished']);
});

// ---- end to end: the child records what the bot actually did (real bot, fake world, practice)

test('Q8 (end to end): "/sell all" sent while the bot is off → after the start, an ask for that update, and the sale never executed', async () => {
  const k = await crashWorld({ positions: 2 });
  try {
    await k.start();
    await k.stop();
    const u = k.world.say('/sell all').update_id;
    await k.start();
    await waitFor(() => k.sent(/You sent <code>\/sell all<\/code> while I was off/).length, { what: 'the fresh question' });
    await sleep(800);
    const recs = k.records();
    const runs = recs.filter((x) => x.kind === 'run' && x.u === u);
    const asks = recs.filter((x) => x.kind === 'ask' && x.u === u);
    assert.equal(runs.length, 1);
    assert.equal(asks.length, 1, 'the prompt is recorded with its update');
    assert.equal(asks[0].pid, runs[0].pid);
    assert.equal(recs.filter((x) => x.kind === 'start' && x.cmd === 'sell').length, 0, 'the sale command was not executed');
    assert.deepEqual(k.openCoins().length, 2, 'nothing sold');
    assert.deepEqual(rule1Runs(recs), []);
  } finally {
    await k.close();
  }
});

test('Q9 (end to end): "/sell all" sent while the bot runs → executed, and no ask is recorded', async () => {
  const k = await crashWorld({ positions: 2 });
  try {
    await k.start();
    const u = k.world.say('/sell all').update_id;
    await waitFor(() => k.records().some((x) => x.kind === 'ran' && x.u === u), { what: 'handled' });
    const recs = k.records();
    assert.equal(recs.filter((x) => x.kind === 'ask').length, 0);
    assert.ok(recs.some((x) => x.kind === 'start' && x.cmd === 'sell' && x.args === 'all'), 'executed');
    assert.deepEqual(rule1Runs(recs), []);
  } finally {
    await k.close();
  }
});
