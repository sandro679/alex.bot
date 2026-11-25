// Random crash testing (Stage F), short version for npm test: 10 seeded scenarios must keep all six
// rules (see randomcrash-kit.js), and a fixed scenario must break them when the bot runs without its
// command log, proving the checks can fail. The long run: test/long/random-crash.mjs.
// Practice mode, an empty fake bot wallet and fake services only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScenario, scriptFor } from './randomcrash-kit.js';

for (let seed = 1; seed <= 10; seed++) {
  test(`random crash scenario ${seed}: all six rules hold`, { timeout: 90_000 }, async () => {
    const r = await runScenario(scriptFor(seed));
    assert.deepEqual(r.violations, [], `seed ${seed}: ${JSON.stringify(r.violations)}`);
  });
}

// /pause runs, then the bot dies just before Telegram confirms it; while it is down, "/sell all"
// is sent. With the command log: /pause doesn't run twice, and "/sell all" asks first.
const fixed = {
  seed: 0,
  positions: 2,
  paused: false,
  online: [{ type: 'typed', text: '/pause' }],
  kill: { kind: 'confirm', after: 1, delayMs: 0 },
  offline: [{ type: 'typed', text: '/sell all', ageSec: 5 }],
  after: [],
};

test('the fixed scenario keeps all six rules with the command log', { timeout: 90_000 }, async () => {
  const r = await runScenario(fixed);
  assert.deepEqual(r.violations, []);
  assert.equal(r.facts.sold, 0, 'nothing sold without a confirmation');
});

test('without the command log (as v4.7.0), the same scenario breaks rule 1 (ran twice) and rule 2 (sold without authorization)', { timeout: 90_000 }, async () => {
  const r = await runScenario(fixed, { noCommandLog: true });
  const rules = new Set(r.violations.map((x) => x.rule));
  assert.ok(rules.has(1), `rule 1 caught: ${JSON.stringify(r.violations)}`);
  assert.ok(rules.has(2), `rule 2 caught: ${JSON.stringify(r.violations)}`);
});
