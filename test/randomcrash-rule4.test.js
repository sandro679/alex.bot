// Rule 4 of the random crash test (Stage F): the completion-marker race fixed on 30 Nov. A command
// counts as finished if the crash kit saw 'ran', or if the same update's handler returned
// ('handlerEnd': same update, same process) and the bot's saved command log lists that update as
// handled. Records of another update or another process never count. The assertion is unchanged.
// Made-up records only: no bot runs here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completedAt, rule4 } from './randomcrash-kit.js';

const A = 100; // the killed process
const B = 200; // the restarted one
const run = (u, at, extra = {}) => ({ kind: 'run', u, at, pid: A, type: 'typed', cmd: 'pause', args: '', ...extra });

test('C1: "ran" for the same update and process: finished at "ran"', () => {
  const x = run(5, 10);
  const recs = [x, { kind: 'handlerEnd', u: 5, at: 12, pid: A }, { kind: 'ran', u: 5, at: 14, pid: A }];
  assert.equal(completedAt(x, recs, []), 14);
});

test('C2: the race — handler returned for this update and the saved log lists it, no "ran": finished at the logged time', () => {
  const x = run(5, 10);
  const recs = [x, { kind: 'start', at: 11, pid: A, type: 'typed', cmd: 'pause' }, { kind: 'end', at: 12, pid: A, type: 'typed', cmd: 'pause' }, { kind: 'handlerEnd', u: 5, at: 12, pid: A }];
  assert.equal(completedAt(x, recs, [{ u: 5, k: 'm:1', at: 13 }]), 13);
});

test('C3: killed in the handler (no handlerEnd, not in the log): interrupted', () => {
  const x = run(5, 10);
  assert.equal(completedAt(x, [x, { kind: 'start', at: 11, pid: A, type: 'typed', cmd: 'pause' }], []), null);
});

test('C4: handler returned but killed before the log was saved (not in the log): interrupted', () => {
  const x = run(5, 10);
  assert.equal(completedAt(x, [x, { kind: 'handlerEnd', u: 5, at: 12, pid: A }], []), null);
  assert.equal(completedAt(x, [x, { kind: 'handlerEnd', u: 5, at: 12, pid: A }], [{ u: 6, at: 13 }]), null, 'another update in the log does not count');
});

test('C5: listed as handled but its handler never returned (log not saved when it began, so not done): interrupted', () => {
  const x = run(5, 10);
  assert.equal(completedAt(x, [x], [{ u: 5, at: 11 }]), null);
});

test('C6: another update\'s or another process\'s completion never counts', () => {
  const x = run(5, 10);
  // Another command (update 6) finished in the same process right after: its 'end', 'handlerEnd' and 'ran' don't count for 5.
  const other = [run(6, 20, { cmd: 'resume' }), { kind: 'end', at: 21, pid: A, type: 'typed', cmd: 'pause' }, { kind: 'handlerEnd', u: 6, at: 21, pid: A }, { kind: 'ran', u: 6, at: 22, pid: A }];
  assert.equal(completedAt(x, [x, ...other], [{ u: 6, at: 21 }]), null, 'update 6 finishing is not update 5 finishing');
  assert.equal(completedAt(x, [x, ...other], [{ u: 5, at: 21 }, { u: 6, at: 21 }]), null, 'a generic "end" of a pause command is not enough: no handlerEnd for update 5');
  // The same update in another process (the restarted bot) is a different run.
  assert.equal(completedAt(x, [x, { kind: 'handlerEnd', u: 5, at: 30, pid: B }, { kind: 'ran', u: 5, at: 31, pid: B }], [{ u: 5, at: 30 }]), null);
  // A handlerEnd from before this run doesn't count.
  assert.equal(completedAt(x, [{ kind: 'handlerEnd', u: 5, at: 5, pid: A }, x], [{ u: 5, at: 6 }]), null);
});

const sent = (...texts) => texts.map((text) => ({ text }));
const scenario = ({ pauseHandled, told = false }) => {
  const resume = run(1, 10, { cmd: 'resume' });
  const pause = run(5, 40);
  const recs = [resume, { kind: 'handlerEnd', u: 1, at: 12, pid: A }, { kind: 'ran', u: 1, at: 13, pid: A }, pause, { kind: 'handlerEnd', u: 5, at: 42, pid: A }];
  const handled = [{ u: 1, at: 12 }, ...(pauseHandled ? [{ u: 5, at: 43 }] : [])];
  return { recs, state: { paused: true, telegram: { handled } }, sent: told ? sent('Bot started', "⚠️ I restarted while running <code>/pause</code>. It may or may not have finished, so I didn't do it again.") : sent('Bot started'), scriptPaused: false };
};

test('R1: /resume finished, then /pause finished in the race window, bot paused: no violation', () => {
  assert.equal(rule4(scenario({ pauseHandled: true })), null);
});

test('R2: /pause not in the saved log and no notice, bot paused: still a violation (the assertion still catches it)', () => {
  assert.equal(rule4(scenario({ pauseHandled: false })), 'buying ends paused, but your last completed choice was resume, and no message says why');
});

test('R3: as R2, but you were told "I restarted while running /pause": no violation', () => {
  assert.equal(rule4(scenario({ pauseHandled: false, told: true })), null);
});

test('R4: without the command log (the counter-check) there is no handled list: only "ran" counts, as before', () => {
  const s = scenario({ pauseHandled: true });
  assert.equal(rule4({ ...s, state: { paused: true } }), 'buying ends paused, but your last completed choice was resume, and no message says why');
});
