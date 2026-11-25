// Measures how long Alex Bot's state saves take on this computer: the v4.7.0 way (write a temp file,
// rename it) and the Stage E way (also force the data onto the disk). Not part of the bot.
//
// It only writes made-up test data into a new temporary folder, and deletes that folder at the end.
// It never reads state.json, bot-wallet.json or .env, never uses the network, and prints no file
// paths or user names.
//
//   node tools/perf/save-cost.mjs            (about a minute)
//   node tools/perf/save-cost.mjs --quick    (a few seconds, for tests)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileDurable } from '../../src/store.js';

const quick = process.argv.includes('--quick');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? process.argv[outArg + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), 'save-cost-results.txt');
const RUNS = quick ? 10 : 200;
const BURST_MS = quick ? 600 : 5000;
const SIZES = [
  ['20 KB', 20 * 1024],
  ['150 KB (about a busy bot)', 150 * 1024],
  ['1 MB', 1024 * 1024],
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexbot-savecost-'));
const file = path.join(dir, 'state.json');
const lines = [];
const say = (s = '') => {
  lines.push(s);
  console.log(s);
};

/** Made-up state-like JSON of about `bytes`. */
function fakeState(bytes) {
  const rows = [];
  let n = 0;
  while (n < bytes) {
    const row = { mint: `FakeMint${rows.length}`.padEnd(44, 'x'), symbol: `T${rows.length}`, amount: String(1e6 + rows.length), costSol: 0.1, openedAt: 1_700_000_000_000 + rows.length };
    rows.push(row);
    n += JSON.stringify(row).length + 4;
  }
  return JSON.stringify({ version: 1, test: true, rows }, null, 2);
}

/** The v4.7.0 save. */
function saveOld(f, text) {
  fs.writeFileSync(`${f}.tmp`, text);
  fs.renameSync(`${f}.tmp`, f);
}

const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return `median ${at(0.5).toFixed(2)} ms · slow (95%) ${at(0.95).toFixed(2)} ms · worst ${s[s.length - 1].toFixed(2)} ms`;
};

function timeSaves(save, text) {
  const t = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = process.hrtime.bigint();
    save(file, text);
    t.push(ms(t0));
  }
  return t;
}

/** Saves at the bot's highest rate (one per 150 ms) while measuring how late a 10 ms timer fires. */
async function burst(save, text) {
  const lags = [];
  const saves = [];
  let expected = performance.now() + 10;
  const probe = setInterval(() => {
    const now = performance.now();
    lags.push(Math.max(0, now - expected));
    expected = now + 10;
  }, 10);
  const end = performance.now() + BURST_MS;
  while (performance.now() < end) {
    const t0 = process.hrtime.bigint();
    save(file, text);
    saves.push(ms(t0));
    await new Promise((r) => setTimeout(r, 150));
  }
  clearInterval(probe);
  return { saves, lags };
}

try {
  say('Alex Bot: how long state saves take on this computer');
  say(`System: ${os.platform()} ${os.release()} · ${os.arch()} · ${os.cpus()[0]?.model ?? 'unknown processor'} · Node ${process.versions.node}`);
  say(`Runs per size: ${RUNS}${quick ? ' (quick)' : ''}`);
  say('');
  for (const [label, bytes] of SIZES) {
    const text = fakeState(bytes);
    const old = timeSaves(saveOld, text);
    const durable = timeSaves(writeFileDurable, text);
    say(`${label}:`);
    say(`  v4.7.0 save:          ${stats(old)}`);
    say(`  Stage E (forced) save: ${stats(durable)}`);
  }
  say('');
  const text = fakeState(150 * 1024);
  for (const [name, save] of [
    ['v4.7.0 save', saveOld],
    ['Stage E (forced) save', writeFileDurable],
  ]) {
    const b = await burst(save, text);
    say(`Busy bot (150 KB, one save every 150 ms, ${(BURST_MS / 1000).toFixed(1)} s) · ${name}:`);
    say(`  each save: ${stats(b.saves)}`);
    say(`  how long other work had to wait: ${stats(b.lags)}`);
  }
  say('');
  say('Done. Nothing on this computer was changed (the test folder was deleted).');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
console.log(outArg > 0 ? `\nThese results were also saved to ${OUT}.` : '\nThese results were also saved to tools/perf/save-cost-results.txt (you can send that file).');
