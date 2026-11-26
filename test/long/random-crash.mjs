// Random crash testing (Stage F), long run: N seeded scenarios (see test/randomcrash-kit.js), each
// with a hard kill at a random moment, checked against six rules. Practice mode and fakes only.
//
//   NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=/tmp/rc-guard.jsonl \
//     node test/long/random-crash.mjs 300 [first-seed]
//
// Exits 1 if any scenario breaks a rule, or the guard recorded an outside connection or a real
// key read. Refuses to start without the network guard.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMany } from '../randomcrash-kit.js';

// R1: refuses to run without the no-live tripwire: node test/run.mjs --script test/long/random-crash.mjs N
if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs');
  process.exit(2);
}

const GUARD_LOG = process.env.GUARD_LOG;
if (!/no-network-guard\.mjs/.test(process.env.NODE_OPTIONS ?? '') || !GUARD_LOG) {
  console.error('Refusing to run: start this under the network guard, with GUARD_LOG set (see test/long/README.md).');
  process.exit(2);
}
const count = Number(process.argv[2] ?? 300);
const from = Number(process.argv[3] ?? 1);
const t0 = Date.now();
let bad = 0;
const results = await runMany({
  from,
  count,
  onResult: (r) => {
    if (r.violations.length) bad++;
    const done = r.seed - from + 1;
    if (r.violations.length || done % 25 === 0 || done === count) {
      console.log(`[${((Date.now() - t0) / 60000).toFixed(1)}m] ${done}/${count} · seed ${r.seed} ${r.violations.length ? `BROKE: ${JSON.stringify(r.violations)}` : 'ok'} · scenarios with problems so far: ${bad}`);
    }
  },
});
const guard = fs.existsSync(GUARD_LOG) ? fs.readFileSync(GUARD_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const guardHits = guard.filter((g) => g.kind !== 'summary');
const totals = results.reduce(
  (t, r) => ({ coins: t.coins + (r.facts.coins ?? 0), sold: t.sold + (r.facts.sold ?? 0), messages: t.messages + (r.facts.messages ?? 0), kills: { ...t.kills, [r.facts.kill]: (t.kills[r.facts.kill] ?? 0) + 1 } }),
  { coins: 0, sold: 0, messages: 0, kills: {} },
);
// Bot copies killed with SIGKILL never write their guard summary line, so the process count is low;
// a blocked connection or a real key read is written the moment it happens, so those are complete.
const report = { scenarios: count, firstSeed: from, scenariosWithProblems: bad, problems: results.filter((r) => r.violations.length), totals, guard: { summaryLines: guard.filter((g) => g.kind === 'summary').length, note: 'killed bot copies write no summary line; blocks and key reads are recorded when they happen', outsideConnectionsOrKeyReads: guardHits.length }, minutes: (Date.now() - t0) / 60000 };
const out = path.join(os.tmpdir(), `alex-bot-random-crash-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify(report, null, 1));
console.log(`DONE ${JSON.stringify({ scenarios: count, withProblems: bad, totals, guardHits: guardHits.length, minutes: report.minutes.toFixed(1) })}`);
console.log(`report: ${out}`);
process.exit(bad || guardHits.length ? 1 : 0);
