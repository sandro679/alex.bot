// R1.3 PF-C4 / PF-E3 helper: runs the real startBot (practice, fake world) and kills its own process
// at one point of the malformed-entry preservation path. The kill points are found by watching the
// file calls the bot makes (test-only patches of node:fs in this child process; src/ is unchanged):
//   a: when the checked save opens its unique temp file (the preserved copy is already done)
//   b: when that temp file is about to be renamed over state.json
//   c: when state.json is read back after the rename
// The no-live tripwire is loaded into this process too (NODE_OPTIONS from the test runner).

import fs from 'node:fs';

if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs');
  process.exit(2);
}

const { env, dataDir, walletFile, point } = JSON.parse(process.argv[2]);
// The marker line lets the parent tell this kill apart from any other exit: on Windows a process
// that kills itself ends with exit code 1 and no signal name, which a crash would also give.
const die = () => {
  fs.writeSync(2, `KILLED AT ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
};
const isTmp = (p) => typeof p === 'string' && /state\.json\.tmp-\d+-[0-9a-f]+$/.test(p);
let renamed = false;
const realOpen = fs.openSync;
fs.openSync = function (p, flags, ...rest) {
  if (point === 'a' && isTmp(p) && flags === 'wx') die();
  return realOpen.call(this, p, flags, ...rest);
};
const realRename = fs.renameSync;
fs.renameSync = function (from, to) {
  if (point === 'b' && isTmp(from)) die();
  const r = realRename.call(this, from, to);
  if (isTmp(from)) renamed = true;
  return r;
};
const realRead = fs.readFileSync;
fs.readFileSync = function (p, ...rest) {
  if (point === 'c' && renamed && typeof p === 'string' && p.endsWith('state.json')) die();
  return realRead.call(this, p, ...rest);
};

const { startBot } = await import('../src/index.js');
const { loadConfig } = await import('../src/config.js');
const config = loadConfig({ env: { ...env, DATA_DIR: dataDir, WALLET_FILE: walletFile }, envFile: null });
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
try {
  const bot = await startBot(config, { log: quiet });
  await bot.stop();
  process.send?.({ done: true });
  process.exit(0);
} catch (e) {
  process.send?.({ error: e.message, safeStop: e.safeStop ?? null });
  process.exit(3);
}
