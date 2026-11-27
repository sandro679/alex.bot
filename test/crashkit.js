// Crash kit for tests: runs the app in a child process (crashkit-child.mjs) against a fake world in
// this process, and kills it hard (or stops it like closing the window) at a chosen moment: just
// before the fake world answers a chosen Telegram or Jupiter request. Nothing in src/ is changed.
// Practice mode and fake services only.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.js';
import { tmpDir, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const CHILD = fileURLToPath(new URL('./crashkit-child.mjs', import.meta.url));
export const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
export const OWNER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const live = new Set();
process.on('exit', () => {
  for (const c of live) c.kill('SIGKILL');
});

/**
 * A bot folder with `positions` open practice coins (COIN1, COIN2, …, oldest first) and, if `ai` is
 * a fake AI server, chat turned on. `paused` / `mode` set the saved state before the first start.
 */
// R1.2: failSavesAtStart: every save fails from the very start. standIns: the started copy's trader gets
// recording stand-ins for liveSwap and setMode (records 'liveSwap' / 'setMode'; live is refused).
export async function crashWorld({ positions = 0, ai = null, paused = false, failSavesFrom = null, failSavesDuring = null, failSavesAtSell = false, noCommandLog = false, failSavesAtStart = false, standIns = false } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const mints = Array.from({ length: positions }, () => randomAddress());
  const book = Object.fromEntries(mints.map((m, i) => [m, { mint: m, symbol: `COIN${i + 1}`, decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: Date.now() - 60_000 + i, boughtSol: 0.1 }]));
  const stateFile = path.join(root, 'data', 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ mode: 'practice', paused, positions: { practice: book, live: {} } }));
  const env = { ...world.env, ...(ai ? { AI_PROVIDER: 'claude', AI_API_KEY: 'test-only-fake-ai-key-0000000000', AI_BASE_URL: ai.url } : {}) };
  const logFile = path.join(root, 'crash-log.jsonl');

  let child = null;
  let exited = null;
  let rule = null;
  const kills = [];
  world.intercept = async (area, method, body) => {
    if (!rule || !child || !rule.when(area, method, body)) return undefined;
    const r = rule;
    rule = null;
    kills.push({ area, method, signal: r.signal, at: Date.now() });
    // deliverFirst: Telegram takes the message (it shows up in the chat), but the bot dies before it hears back.
    if (r.deliverFirst && method === 'sendMessage') world.sent.push({ id: world.nextMessageId++, chatId: body.chat_id, text: body.text, markup: body.reply_markup ?? null });
    child.kill(r.signal);
    exited.then(() => r.resolve());
    return 'drop'; // this request is never answered
  };

  const records = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const k = {
    world,
    root,
    mints,
    kills,
    /** Start a copy of the bot and wait until it has handled its backlog (first poll done). */
    async start() {
      const before = records().length;
      // The ipc channel lets the child notice when this process is gone, so no copy is left running.
      child = spawn(process.execPath, [CHILD, JSON.stringify({ root, env, logFile, failSavesFrom, failSavesDuring, failSavesAtSell, noCommandLog, failSavesAtStart, standIns })], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      live.add(child);
      child.once('exit', () => live.delete(child));
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
      const t0 = Date.now();
      for (;;) {
        const rs = records().slice(before);
        if (rs.some((r) => r.kind === 'ready' && r.pid === child.pid)) break;
        const done = await Promise.race([exited, sleep(20).then(() => null)]);
        if (done || Date.now() - t0 > 20_000) throw new Error(`bot copy did not start: ${JSON.stringify(done)} ${stderr.slice(0, 500)} ${JSON.stringify(rs.slice(-3))}`);
      }
      k.runs = (k.runs ?? 0) + 1;
      return child.pid;
    },
    /** Kill (SIGKILL by default) just before the fake world answers the first request matching `when`. */
    killWhen(when, { signal = 'SIGKILL', timeoutMs = 15_000, deliverFirst = false } = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          rule = null;
          reject(new Error(`the kill point was never reached within ${timeoutMs} ms`));
        }, timeoutMs);
        rule = { when, signal, deliverFirst, resolve: () => (clearTimeout(timer), resolve()) };
      });
    },
    /** Stop the copy like closing the window (SIGTERM: save and stop). */
    async stop() {
      if (!child || child.exitCode !== null || child.signalCode) return;
      child.kill('SIGTERM');
      await exited;
    },
    alive: () => Boolean(child && child.exitCode === null && !child.signalCode),
    /** Kill the running copy hard, now (if one is running). */
    async kill() {
      rule = null;
      if (child && k.alive()) {
        child.kill('SIGKILL');
        await exited;
      }
    },
    /** Cancel a kill rule that was never reached. */
    cancelKill: () => (rule = null),
    records,
    /** Commands started, by run (pid order): [{ run, cmd, args, type }]. */
    started(cmd) {
      const pids = [...new Set(records().filter((r) => r.kind === 'ready').map((r) => r.pid))];
      return records()
        .filter((r) => r.kind === 'start' && (!cmd || r.cmd === cmd))
        .map((r) => ({ run: pids.indexOf(r.pid) + 1, cmd: r.cmd, args: r.args, type: r.type }));
    },
    errors: () => records().filter((r) => r.kind === 'error' || r.kind === 'crash'),
    /** The state file as it is on disk. */
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    /** Replace the saved state (only while no copy is running): a prepared saved state. */
    writeState: (data) => fs.writeFileSync(stateFile, JSON.stringify(data)),
    openCoins: (s = k.state()) => Object.values(s.positions?.practice ?? {}).map((p) => p.symbol).sort(),
    sent: (re) => world.sent.filter((m) => re.test(m.text)),
    async close() {
      if (child && k.alive()) {
        child.kill('SIGKILL');
        await exited;
      }
      world.close();
    },
  };
  return k;
}

/** True for the bot's getUpdates call that confirms update `u` (offset higher than its id). */
export const confirms = (u) => (area, method, body) => area === 'telegram' && method === 'getUpdates' && (body.offset ?? 0) > u.update_id;
/** True for a Telegram message the bot sends whose text matches `re`. */
export const sends = (re) => (area, method, body) => area === 'telegram' && method === 'sendMessage' && re.test(String(body.text ?? ''));
/** "/sell N": send it, wait for the question, return { ask, yes } (yes = the one-time button's data). */
export async function askSell(k, text = '/sell 1', re = /Sell \$COIN1/) {
  const { waitFor } = await import('./helpers.js');
  const n = k.world.sent.length;
  k.world.say(text);
  const ask = await waitFor(() => k.world.sent.slice(n).find((m) => re.test(m.text)), { what: `question for ${text}` });
  return { ask, yes: k.world.buttons(ask).find((b) => b.callback_data.startsWith('sc!')).callback_data };
}
export { sleep };
