// Child process for release-check.mjs ONLY: runs one copy of the bot (this one, or v4.7.0 from the
// temp folder) against the fake world in the parent, so stopping it ends the process, as quitting the
// app does. The tripwire and the network guard are inherited from test/run.mjs (NODE_OPTIONS); another
// copy's classes are armed with armCopy before any of its code is loaded. Practice and fakes only.
//
// IPC: sends { ready } once started; answers 'report' with the trader's state; 'stop' saves, stops and
// ends the process.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
if (!T?.armCopy || !/no-network-guard\.mjs/.test(process.env.NODE_OPTIONS ?? '')) {
  console.error('The tripwire or the network guard is not loaded. Run through: node test/run.mjs --script test/long/release-check.mjs');
  process.exit(2);
}
process.on('disconnect', () => process.exit(1)); // the release check is gone: stop too

const cfg = JSON.parse(process.argv[2]);
const own = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const src = path.join(path.resolve(cfg.appRoot), 'src');
const other = path.resolve(cfg.appRoot) !== own;
if (other) await T.armCopy(src); // before any of its code runs
const load = (f) => import(pathToFileURL(path.join(src, f)).href);
const { loadConfig } = await load('config.js');
const { startBot } = await load('index.js');

const quiet = { info() {}, warn() {}, error: (...a) => process.stderr.write(`${a.map(String).join(' ').slice(0, 500)}\n`) };
const config = loadConfig({ env: { ...cfg.env, DATA_DIR: cfg.dataDir, WALLET_FILE: cfg.walletFile }, envFile: null });
const bot = await startBot(config, { log: quiet });

const report = () => {
  const t = bot.trader;
  return {
    mode: t.state.mode,
    wallets: Object.fromEntries(Object.entries(t.state.wallets).map(([w, x]) => [w, x.name])),
    practice: Object.fromEntries(Object.entries(t.state.positions?.practice ?? {}).map(([m, p]) => [m, { amount: String(p.amount), costSol: p.costSol }])),
    sells: (t.state.history ?? []).filter((h) => h.side === 'sell').map((h) => h.mint),
    buySol: t.settings().buySol,
    tripwireHits: T.hits.length,
  };
};
process.on('message', async (m) => {
  if (m === 'report') process.send({ report: report() });
  if (m === 'stop') {
    await bot.stop();
    process.exit();
  }
});
process.send({ ready: { pid: process.pid, armed: other ? T.armed.has(src) : null } });
