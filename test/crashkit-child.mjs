// Child process for crash tests (started by crashkit.js, never by itself): runs the whole app against
// the fake world in the parent process, so the parent can kill it hard at a chosen moment.
// Every command it starts and finishes is appended to a log file with a synchronous write, so the
// record survives a kill. Practice mode and fake services only; the network guard, when the parent
// runs under it, is inherited through NODE_OPTIONS.

import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createApp } from '../src/app.js';
import { Commands, riskOf } from '../src/commands.js';
import { Telegram } from '../src/telegram.js';
import { CopyTrader } from '../src/trader.js';

// R1: refuses to run without the no-live tripwire (inherited from test/run.mjs).
if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('The no-live tripwire is not loaded. Run this through: node test/run.mjs');
  process.exit(2);
}

const cfg = JSON.parse(process.argv[2]);
process.on('disconnect', () => process.exit(1)); // the test process is gone: stop too
const rec = (o) => fs.appendFileSync(cfg.logFile, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...o })}\n`);

// Test-only fault: from the moment the named command arrives (before anything is recorded), every
// state save fails, as on a full or broken disk.
let savesFail = !!cfg.failSavesAtStart;
// R2: the fault is at the disk itself (the first write of a save's temp file), so a failed save goes
// through the bot's real save-failure handling, exactly as a full or broken disk would.
const origOpenSync = fs.openSync;
fs.openSync = function (file, flags, ...rest) {
  if (savesFail && String(file).endsWith('.tmp') && String(file).startsWith(cfg.root)) throw Object.assign(new Error('test fault: disk write failed'), { code: 'ENOSPC' });
  return origOpenSync.call(this, file, flags, ...rest);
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
// Every Telegram update the bot runs a command for: 'run' when it reaches the bot, 'begun' when the
// command itself starts (after the command log saved "started"), 'ran' when it is done (after the
// command log marked it handled). Used by the random crash test (Stage F).
// 'ask': inside a run, the bot asked you to confirm again (a money command found waiting after a
// restart) instead of running the command. Tagged with the update it belongs to, so the random crash
// test counts actual executions, not confirmation prompts (seed 519, 1 Dec).
const runningUpdate = new AsyncLocalStorage();
const origAskFresh = Commands.prototype.askFresh;
Commands.prototype.askFresh = async function (cmd, args) {
  rec({ kind: 'ask', u: runningUpdate.getStore() ?? null, cmd, args: (args ?? []).join(' ') });
  return origAskFresh.call(this, cmd, args);
};
const origRunLogged = Telegram.prototype.runLogged;
Telegram.prototype.runLogged = async function (update, info, fn) {
  rec({ kind: 'run', u: update.update_id, type: info.type, cmd: info.cmd, args: info.cmd === 'text' ? '' : (info.args ?? []).join(' '), risk: riskOf(info.type, info.cmd, info.args ?? []) });
  // 'handlerEnd': this exact update's command returned (before the command log marks it handled).
  // Not written if the command threw, was never run, or the process died first.
  const r = await runningUpdate.run(update.update_id, () =>
    origRunLogged.call(this, update, info, async () => {
      // 'begun': the command log saved "started" and the command itself begins now. A run without it
      // was killed before the bot did anything for that update (8 Dec, seed 4 on Windows).
      rec({ kind: 'begun', u: update.update_id });
      const out = await fn();
      rec({ kind: 'handlerEnd', u: update.update_id });
      return out;
    }),
  );
  rec({ kind: 'ran', u: update.update_id });
  return r;
};
// Test-only: start without the command log (as v4.7.0), to prove the safety checks catch it.
if (cfg.noCommandLog) {
  const origStart = Telegram.prototype.start;
  Telegram.prototype.start = function (...a) {
    // R1.2: without the command log there is no outbox, so the startup notice that startBot queued
    // there is sent directly instead, as v4.7.0 did (the counter-check keeps measuring the same thing).
    const box = this.cmdLog?.data?.outbox;
    const startup = Array.isArray(box) ? box.filter((i) => i?.kind === 'startup') : [];
    if (startup.length) {
      this.cmdLog.data.outbox = box.filter((i) => i?.kind !== 'startup');
      try {
        this.cmdLog.store.saveNow(); // off the disk too, as if it never went into an outbox
      } catch {}
    }
    this.cmdLog = null;
    const r = origStart.apply(this, a);
    for (const n of startup) this.send(n.text, { replyMarkup: n.markup }).catch(() => {});
    return r;
  };
}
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
let standInsDone = false;
const installStandIns = (t) => {
  // R1.2 tests: recording stand-ins on THIS copy's trader only (the tripwire still guards the real ones).
  let n = 0;
  t.liveSwap = async (inputMint, outputMint, amount) => {
    rec({ kind: 'liveSwap', inputMint, outputMint, amount: String(amount) });
    if (inputMint === 'So11111111111111111111111111111111111111112') throw new Error('stand-in: no live buys in tests');
    return { signature: `standin_${++n}`, inAmount: BigInt(amount), outAmount: 1000n };
  };
  const realSetMode = t.setMode;
  t.setMode = (m) => (rec({ kind: 'setMode', m }), m === 'live' ? undefined : realSetMode.call(t, m));
};
while (!app.ctx.bot?.tg?.polledOnce) {
  if (cfg.standIns && !standInsDone && app.ctx.bot?.trader) {
    installStandIns(app.ctx.bot.trader);
    standInsDone = true;
  }
  if (Date.now() - t0 > 15_000) {
    rec({ kind: 'error', text: 'bot did not start' });
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 20));
}
if (cfg.standIns && !standInsDone) installStandIns(app.ctx.bot.trader);
rec({ kind: 'ready' });
// Same as closing the window in the real app (src/app.js): save and stop.
process.on('SIGTERM', async () => {
  rec({ kind: 'sigterm' });
  await app.stop();
  process.exit(0);
});
