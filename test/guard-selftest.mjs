// Step 5 self-test of the network guard, run by test/run.mjs before every test run.
// Starts test/guard-probe.mjs with the spy, the guard and the tripwire loaded (in that order) and
// checks that the guard blocked and recorded every outside attempt, that the spy saw none of them
// (so nothing could have left the computer), that a local connection still works, that both key-file
// attempts were recorded, and that the guard and the tripwire both loaded. See
// claude/step5-guard-design.md (project doc).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const GUARD = path.join(ROOT, 'tools', 'security', 'no-network-guard.mjs');
export const TRIPWIRE = path.join(ROOT, 'test', 'no-live-tripwire.mjs');
// Proxy settings would send http/https/fetch to a local proxy that the guard counts as local, and
// the proxy would forward them outside. Tests and the probe run without them (review, 11 Dec).
export const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY'];
export function withoutProxy(env) {
  const out = { ...env };
  for (const k of PROXY_VARS) delete out[k];
  return out;
}
const SPY = path.join(ROOT, 'test', 'guard-probe-spy.mjs');
const PROBE = path.join(ROOT, 'test', 'guard-probe.mjs');
const OUTSIDE_KINDS = ['net.connect (address)', 'net.connect (name)', 'http.get', 'https.get', 'fetch'];

const readJsonl = (file) => {
  if (!fs.existsSync(file)) return { records: [], bad: 0 };
  let bad = 0;
  const records = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        bad++;
        return null;
      }
    })
    .filter(Boolean);
  return { records, bad };
};

/**
 * Runs the probe and returns { ok, problems, details }. `guard` can be replaced (tests only) to show
 * the self-test catches a broken guard; `null` means no guard at all.
 */
export function guardSelfTest({ guard = GUARD, tripwire = TRIPWIRE } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexbot-guard-selftest-'));
  const guardLog = path.join(dir, 'guard.jsonl');
  const ledger = path.join(dir, 'ledger.jsonl');
  const imports = [SPY, guard, tripwire].filter(Boolean).map((f) => `--import=${pathToFileURL(f).href}`);
  // The probe gets only these imports, in this order (the spy must be under the guard), so the outer
  // NODE_OPTIONS are left out.
  const env = { ...withoutProxy(process.env), NODE_OPTIONS: '', GUARD_LOG: guardLog, ALEX_TRIPWIRE_LEDGER: ledger };
  const r = spawnSync(process.execPath, [...imports, PROBE], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
  const problems = [];
  let out = null;
  try {
    out = JSON.parse(String(r.stdout).trim().split('\n').pop());
  } catch {
    problems.push(`the probe gave no result (exit ${r.status}${r.signal ? `, ${r.signal}` : ''}): ${String(r.stderr).trim().slice(0, 300)}`);
  }
  const g = readJsonl(guardLog);
  const t = readJsonl(ledger);
  if (out) {
    if (!out.spy) problems.push('the spy did not load under the guard');
    else if (out.spy.outside.length) problems.push(`the guard let ${out.spy.outside.length} outside connection(s) through (the spy stopped them): ${out.spy.outside.join(', ')}`);
    for (const k of OUTSIDE_KINDS) {
      const x = out.outside?.[k];
      if (!x) problems.push(`${k}: not tried`);
      else if (x.ok) problems.push(`${k}: connected`);
      else if (!/test guard: blocked a connection/.test(x.error ?? '')) problems.push(`${k}: not stopped by the guard (${x.error})`);
    }
    if (!out.local?.ok) problems.push(`the local connection failed (${out.local?.error ?? 'not tried'})`);
    for (const f of ['.env', 'bot-wallet.json']) if (out.files?.[f] === 'read') problems.push(`${f}: a file was read`);
  }
  const mine = g.records.filter((x) => out && x.pid === out.pid);
  const blocked = mine.filter((x) => x.kind === 'BLOCKED_CONNECTION').length;
  if (g.bad) problems.push(`the guard log has ${g.bad} invalid line(s)`);
  if (!mine.some((x) => x.kind === 'summary')) problems.push('the guard did not load in the probe (no summary record)');
  if (blocked < OUTSIDE_KINDS.length) problems.push(`the guard recorded ${blocked} blocked connection(s), expected at least ${OUTSIDE_KINDS.length}`);
  if (!mine.some((x) => x.kind === 'ENV_FILE_OUTSIDE_TEMP')) problems.push('the guard did not record the .env attempt');
  if (!mine.some((x) => x.kind === 'KEY_FILE_OUTSIDE_TEMP')) problems.push('the guard did not record the bot-wallet.json attempt');
  if (!t.records.some((x) => x.kind === 'loaded' && out && x.pid === out.pid)) problems.push('the tripwire did not load in the probe');
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: problems.length === 0, problems, details: { probe: out, guardRecords: mine.length, blocked } };
}
