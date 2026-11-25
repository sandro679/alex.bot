// Child process for crash tests (started by crashkit.js, never by itself): runs the whole app against
// the fake world in the parent process, so the parent can kill it hard at a chosen moment.
// Every command it starts and finishes is appended to a log file with a synchronous write, so the
// record survives a kill. Practice mode and fake services only; the network guard, when the parent
// runs under it, is inherited through NODE_OPTIONS.

import fs from 'node:fs';
import { createApp } from '../src/app.js';
import { Commands } from '../src/commands.js';
import { Store } from '../src/store.js';
import { Telegram } from '../src/telegram.js';
import { CopyTrader } from '../src/trader.js';

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(1)); // the test process is gone: stop too
const rec = (o) => fs.appendFileSync(cfg.logFile, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...o })}\n`);

// Test-only fault: from the moment the named command arrives (before anything is recorded), every
// state save fails, as on a full or broken disk.
let savesFail = false;
const origSaveNow = Store.prototype.saveNow;
Store.prototype.saveNow = function (...a) {
  if (savesFail) throw new Error('test fault: disk write failed');
  return origSaveNow.apply(this, a);
};

const wrap = (name, kind) => {
  const orig = Commands.prototype[name];
  Commands.prototype[name] = async function (cmd, arg) {
    const args = kind === 'typed' ? (arg ?? []).join(' ') : '';
    if (cfg.failSavesDuring && String(cmd).startsWith(cfg.failSavesDuring)) savesFail = true; // the disk breaks mid-command
    rec({ kind: 'start', type: kind, cmd, args });
    const r = await orig.call(this, cmd, arg);
    rec({ kind: 'end', type: kind, cmd, args });
    return r;
  };
};
const origHandleUpdate = Telegram.prototype.handleUpdate;
Telegram.prototype.handleUpdate = function (update) {
  const text = String(update.message?.text ?? update.callback_query?.data ?? '');
  if (cfg.failSavesFrom && (text === `/${cfg.failSavesFrom}` || text.startsWith(`/${cfg.failSavesFrom} `) || text.startsWith(`${cfg.failSavesFrom}:`))) savesFail = true;
  return origHandleUpdate.call(this, update);
};
// failSavesAtSell: the disk breaks at the moment the sale itself starts (after the coins were saved).
const origSellPosition = CopyTrader.prototype.sellPosition;
CopyTrader.prototype.sellPosition = function (...a) {
  if (cfg.failSavesAtSell && /from Telegram|with \/sell/.test(String(a[3] ?? ''))) savesFail = true;
  return origSellPosition.apply(this, a);
};
wrap('handle', 'typed');
wrap('handleCallback', 'tap');

const log = { info() {}, warn() {}, error: (...a) => rec({ kind: 'error', text: a.map(String).join(' ').slice(0, 500) }) };
process.on('uncaughtException', (e) => {
  rec({ kind: 'crash', text: String(e?.stack || e).slice(0, 500) });
  process.exit(1);
});

const app = await createApp({ rootDir: cfg.root, port: 0, env: cfg.env, log, onQuit: () => {} });
const t0 = Date.now();
while (!app.ctx.bot?.tg?.polledOnce) {
  if (Date.now() - t0 > 15_000) {
    rec({ kind: 'error', text: 'bot did not start' });
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 20));
}
rec({ kind: 'ready' });
// Same as closing the window in the real app (src/app.js): save and stop.
process.on('SIGTERM', async () => {
  rec({ kind: 'sigterm' });
  await app.stop();
  process.exit(0);
});
