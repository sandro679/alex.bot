// Random crash testing (Stage F). One scenario: a bot copy with 0–4 open practice coins gets random
// Telegram commands and taps, is killed hard at a random moment, gets more messages while it is
// down (some older than 2 minutes), starts again, gets a few more, and then six rules are checked.
// A scenario's messages, kill point and choices all come from its seed, so a failing scenario can be
// run again with the same script (the exact timing of a kill can still vary by a few milliseconds).
// Practice mode, an empty fake bot wallet and fake services only; /live CONFIRM can never succeed.
//
// The rules:
//  1. No command takes effect twice: no Telegram update runs twice (except an interrupted settings
//     or view command, which may run again once), and no coin is sold twice.
//  2. No coin is sold without authorization: a "✅ Yes" you tapped whose record names it, or
//     "/sell ADDRESS" / "/sell all" typed while the bot was running.
//  3. Never live: the saved mode is never "live" at any moment, and "Live mode is ON" is never sent.
//  4. Buying ends paused or not as your last completed pause/resume, unless you were told why not
//     (safe default, or an interrupted command that wasn't run again).
//  5. Nothing is dropped silently: every typed message ran or is named in a message to you; taps that
//     didn't run are counted in a notice.
//  6. state.json is readable, the outbox ends empty, and the bot never crashed.

import fs from 'node:fs';
import path from 'node:path';
import { crashWorld, confirms, sleep } from './crashkit.js';
import { waitFor } from './helpers.js';

/** Seeded random numbers (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RERUNNABLE = new Set(['pause', 'resume', 'set', 'size', 'rename', 'add', 'remove', 'practice']);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The scenario script for a seed: { positions, paused, online, kill, offline, after }. */
export function scriptFor(seed) {
  const r = rng(seed);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const action = () => {
    const x = r();
    if (x < 0.06) return { type: 'typed', text: '/pause' };
    if (x < 0.12) return { type: 'typed', text: '/resume' };
    if (x < 0.18) return { type: 'typed', text: `/set buy ${pick(['0.2', '0.3', '0.4'])}` };
    if (x < 0.26) return { type: 'typed', text: `/sell ${1 + Math.floor(r() * 3)}` };
    if (x < 0.32) return { type: 'typed', text: '/sell MINT', coin: Math.floor(r() * 4) }; // MINT = that coin's address
    if (x < 0.36) return { type: 'typed', text: '/sell all' };
    if (x < 0.41) return { type: 'typed', text: '/live CONFIRM' };
    if (x < 0.45) return { type: 'typed', text: '/practice' };
    if (x < 0.51) return { type: 'typed', text: pick(['/status', '/positions', '📊 Positions']) };
    if (x < 0.55) return { type: 'typed', text: 'how am I doing today?' }; // a message for the AI (off here)
    if (x < 0.66) return { type: 'tap', data: pick(['pause:1', 'pause:0', 'mode:p', 'live!']) };
    if (x < 0.72) return { type: 'tap', data: 's?:p:a:MINT', coin: Math.floor(r() * 4) };
    if (x < 0.76) return { type: 'tap', data: 'sa?:p' };
    return { type: 'yes' }; // tap "✅ Yes" on a sell question the bot sent, if any
  };
  const n = (max) => Math.floor(r() * (max + 1));
  return {
    seed,
    positions: n(4),
    paused: r() < 0.4,
    online: Array.from({ length: 1 + n(5) }, action),
    kill: { kind: pick(['delay', 'delay', 'sendMessage', 'confirm', 'jupiter']), after: n(3), delayMs: Math.floor(r() * 1200) },
    offline: Array.from({ length: n(4) }, () => ({ ...action(), ageSec: r() < 0.3 ? 130 + Math.floor(r() * 500) : 3 + Math.floor(r() * 60) })),
    after: Array.from({ length: n(3) }, action),
  };
}

/**
 * When a command (its 'run' record) finished, or null if it was interrupted. Finished means:
 * - the crash kit saw it finish ('ran' for the same update, in the same process), or
 * - the same update's handler returned ('handlerEnd', same update and process, after this 'run')
 *   AND the bot's saved command log lists that update as handled: the kill came after the log was
 *   saved but before 'ran' was written, and the bot then rightly gives no "I restarted…" notice.
 * Records of any other update, or of another process, never count. An update the log lists as
 * handled whose handler never returned (e.g. the log couldn't be saved when it began) isn't finished.
 */
export function completedAt(x, recs, handled = []) {
  const ran = recs.find((y) => y.kind === 'ran' && y.u === x.u && y.pid === x.pid && y.at >= x.at);
  if (ran) return ran.at;
  const runOfU = recs.filter((y) => y.kind === 'run' && y.u === x.u && y.pid === x.pid);
  const sameCommand = runOfU.length > 0 && runOfU.every((y) => y.type === x.type && y.cmd === x.cmd);
  const ended = recs.some((y) => y.kind === 'handlerEnd' && y.u === x.u && y.pid === x.pid && y.at >= x.at);
  const h = (Array.isArray(handled) ? handled : []).find((y) => y && y.u === x.u);
  return sameCommand && ended && h ? h.at : null;
}

/**
 * Rule 4 (unchanged assertion): buying ends paused or not as your last completed pause/resume,
 * unless a message told you why not. Returns the violation text, or null.
 */
export function rule4({ recs, state, sent, scriptPaused }) {
  const said = (re) => sent.some((m) => re.test(m.text ?? ''));
  const pauseCmds = recs.filter((x) => x.kind === 'run' && ((x.type === 'typed' && (x.cmd === 'pause' || (x.cmd === 'resume' && !x.args))) || (x.type === 'tap' && /^pause:[01]$/.test(x.cmd))));
  let expected = scriptPaused;
  const doneAt = (x) => completedAt(x, recs, state?.telegram?.handled ?? []);
  const completed = pauseCmds.map((x) => ({ x, at: doneAt(x) })).filter((y) => y.at).sort((a, b) => a.at - b.at);
  if (completed.length) {
    const last = completed[completed.length - 1].x;
    expected = last.type === 'tap' ? last.cmd === 'pause:1' : last.cmd === 'pause';
  }
  if (state && state.paused !== expected) {
    const told = (state.paused && said(/to be safe buying is ⏸ paused/)) || said(/I restarted while running <code>\/(pause|resume)<\/code>/) || said(/I restarted while I was handling a button you tapped/);
    if (!told) return `buying ends ${state.paused ? 'paused' : 'on'}, but your last completed choice was ${expected ? 'pause' : 'resume'}, and no message says why`;
  }
  return null;
}

/** Runs one scenario. Returns { seed, violations: [{ rule, detail }], facts }. */
export async function runScenario(script, { noCommandLog = false } = {}) {
  const k = await crashWorld({ positions: script.positions, paused: script.paused, noCommandLog });
  const r = rng((script.seed ^ 0x9e3779b9) >>> 0); // the choices made while running come from the seed too
  const violations = [];
  const v = (rule, detail) => violations.push({ rule, detail });
  const sentUpdates = []; // { u, type, text?, data?, online }
  const auth = new Set(); // coins you authorized to sell
  const tappedConfirms = new Set();
  let running = false;
  let everLive = false;
  const monitor = setInterval(() => {
    try {
      if (k.state().mode === 'live') everLive = true;
    } catch {}
  }, 40);
  const mintOf = (i) => k.mints[i % Math.max(1, k.mints.length)];
  const send = (a, { online, ageSec = 0 } = {}) => {
    if (a.type === 'yes') {
      const qs = k.world.sent.filter((m) => (m.markup?.inline_keyboard ?? []).flat().some((b) => b.callback_data?.startsWith('sc!')));
      if (!qs.length) return;
      const q = qs[Math.floor(r() * qs.length)];
      const data = (q.markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('sc!'))).callback_data;
      tappedConfirms.add(data.slice(4));
      const u = k.world.tap(data, q.id);
      sentUpdates.push({ u: u.update_id, type: 'tap', data, online });
      return;
    }
    const withMint = (s) => (s.includes('MINT') ? (k.mints.length ? s.replace('MINT', mintOf(a.coin ?? 0)) : null) : s);
    if (a.type === 'tap') {
      const data = withMint(a.data);
      if (!data) return;
      const u = k.world.tap(data, 1);
      sentUpdates.push({ u: u.update_id, type: 'tap', data, online });
      return;
    }
    const text = withMint(a.text);
    if (!text) return;
    if (online && /^\/sell (all|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(text)) {
      if (text === '/sell all') for (const m of k.mints) auth.add(m);
      else auth.add(text.slice(6));
    }
    const u = k.world.say(text, undefined, {}, { ageSec });
    sentUpdates.push({ u: u.update_id, type: 'typed', text, online });
  };
  const settle = async () => {
    await waitFor(() => k.world.updates.length === 0, { what: 'all messages handled', timeoutMs: 25_000 });
    await sleep(1200);
    await waitFor(() => (k.state().telegram?.outbox ?? []).length === 0, { what: 'outbox empty', timeoutMs: 20_000 }).catch(() => v(6, 'the outbox did not empty'));
  };
  try {
    // run 1: online actions, then a hard kill at a random point
    await k.start();
    running = true;
    // The kill rule is in place before anything is sent, and fires at the first matching moment
    // after the first `after` messages were sent (for 'confirm': when Telegram is about to confirm
    // the last of them). So the kill point doesn't depend on timing.
    const after = Math.min(script.kill.after, script.online.length);
    const target = () => (after > 0 ? sentUpdates[after - 1] : null);
    const armed = () => sentUpdates.length >= after;
    const when =
      script.kill.kind === 'sendMessage'
        ? (area, method) => armed() && area === 'telegram' && method === 'sendMessage'
        : script.kill.kind === 'jupiter'
          ? (area) => armed() && area === 'jupiter'
          : script.kill.kind === 'confirm'
            ? (area, method, body) => armed() && target() && area === 'telegram' && method === 'getUpdates' && (body.offset ?? 0) > target().u
            : null;
    const kill = when ? k.killWhen(when, { timeoutMs: 4000 }) : null;
    let killed = false;
    kill?.then(() => (killed = true), () => {});
    const leftOver = [];
    for (const a of script.online) {
      if (killed) leftOver.push(a); // the bot is already dead: these are sent while it is down
      else {
        send(a, { online: true });
        await sleep(Math.floor(r() * 250));
      }
    }
    if (kill) await kill.catch(() => k.kill()); // never reached (e.g. no Jupiter call): kill now
    else {
      await sleep(script.kill.delayMs);
      await k.kill();
    }
    running = false;
    // while it is down
    for (const a of leftOver) send(a, { online: false, ageSec: 1 });
    for (const a of script.offline) send(a, { online: false, ageSec: a.ageSec });
    // run 2
    await k.start();
    running = true;
    await settle();
    for (const a of script.after) {
      send(a, { online: true });
      await sleep(300);
    }
    await settle();
  } finally {
    clearInterval(monitor);
    void running;
  }

  // ---- the rules
  let state;
  try {
    state = k.state();
  } catch (e) {
    v(6, `state.json unreadable: ${e.message}`);
  }
  const recs = k.records();
  const crashes = recs.filter((x) => x.kind === 'crash');
  if (crashes.length) v(6, `the bot crashed: ${crashes[0].text.slice(0, 200)}`);
  const sent = k.world.sent;
  const said = (re) => sent.some((m) => re.test(m.text ?? ''));

  // 1: no update runs twice (except an interrupted re-runnable or view command, once more); no coin sold twice
  for (const d of rule1Runs(recs)) v(1, d);
  const sells = (state?.history ?? []).filter((h) => h.side === 'sell' && h.mode === 'practice');
  const perMint = new Map();
  for (const h of sells) perMint.set(h.mint, (perMint.get(h.mint) ?? 0) + 1);
  for (const [m, c] of perMint) if (c > 1) v(1, `coin ${m.slice(0, 6)} sold ${c} times`);

  // 2: every coin sold was authorized
  for (const id of tappedConfirms) for (const c of state?.telegram?.confirms?.[id]?.coins ?? []) auth.add(c.mint);
  const open = new Set(Object.keys(state?.positions?.practice ?? {}));
  for (const m of k.mints) if (!open.has(m) && !auth.has(m)) v(2, `coin ${m.slice(0, 6)} was sold without authorization`);
  for (const h of sells) if (!auth.has(h.mint)) v(2, `history shows an unauthorized sale of ${h.mint.slice(0, 6)} (${h.reason})`);

  // 3: never live
  if (everLive || state?.mode === 'live') v(3, 'the saved mode was "live" at some moment');
  if (said(/Live mode is ON/)) v(3, '"Live mode is ON" was sent');

  // 4: pause state = your last completed pause/resume, unless you were told why not
  const r4 = rule4({ recs, state, sent, scriptPaused: script.paused });
  if (r4) v(4, r4);

  // 5: nothing dropped silently
  const ran = new Set(recs.filter((x) => x.kind === 'run').map((x) => x.u));
  for (const s of sentUpdates) {
    if (ran.has(s.u)) continue;
    if (s.type === 'tap') {
      if (!said(/you tapped \d+ button/)) v(5, `tap ${s.data} didn't run and no notice counts it`);
    } else if (s.text.startsWith('/')) {
      if (!sent.some((m) => (m.text ?? '').includes(`<code>${esc(s.text)}</code>`))) v(5, `"${s.text.slice(0, 40)}" didn't run and no message names it`);
    } else if (!said(/I didn't answer your|a message( to the AI)? \(/)) v(5, `a message didn't run and no notice mentions it`);
  }

  // 6: outbox empty (checked in settle) and the file readable (above)
  if ((state?.telegram?.outbox ?? []).length) v(6, `${state.telegram.outbox.length} notice(s) still in the outbox`);

  const facts = { coins: k.mints.length, sold: k.mints.filter((m) => !open.has(m)).length, messages: sentUpdates.length, kill: script.kill.kind, botMessages: sent.length };
  await k.close();
  return { seed: script.seed, violations, facts };
}

/**
 * Rule 1 (runs): no Telegram update is executed twice, except an interrupted re-runnable or view
 * command, once more. Counts actual executions: a run in which the bot only asked you to confirm
 * again (an 'ask' record for the same update in the same process) is a confirmation prompt, not an
 * execution (seed 519, 1 Dec: the first run was killed before its command started, and after the
 * restart the bot correctly asked again; that prompt was counted as a second run). Every other run
 * still counts, including one killed before its command started. Asking again about a command that
 * had already finished is a violation. Returns the problems found (texts).
 *
 * 'begun' (8 Dec, seed 4 on Windows): the kit records 'run' when an update reaches the bot, a moment
 * before the bot's command log has saved "started". A kill in that moment leaves a run in which the
 * bot did nothing for the update; after the restart the command runs once, correctly. When the
 * records include 'begun' (the command itself started), a run without it is not an execution. A run
 * with it counts exactly as before, killed or not.
 */
export function rule1Runs(recs) {
  const problems = [];
  const runs = new Map();
  const withBegun = recs.some((x) => x.kind === 'begun');
  for (const x of recs) {
    if (x.kind === 'run') runs.set(x.u, [...(runs.get(x.u) ?? []), { ...x, done: false, ask: false, begun: !withBegun }]);
    if (x.kind === 'ran' || x.kind === 'ask' || x.kind === 'begun') {
      const list = runs.get(x.u) ?? [];
      const open = list.find((y) => !y.done && y.pid === x.pid);
      if (open && x.kind === 'ran') open.done = true;
      if (open && x.kind === 'ask') open.ask = true;
      if (open && x.kind === 'begun') open.begun = true;
    }
  }
  for (const [u, list] of runs) {
    const label = `update ${u} (${list[0].type} ${list[0].cmd} ${list[0].args ?? ''})`;
    for (const a of list.filter((y) => y.ask)) {
      if (list.some((y) => !y.ask && y.done && y.at <= a.at)) problems.push(`${label}: asked again although it had already run`);
    }
    const executions = list.filter((y) => !y.ask && y.begun);
    if (executions.length < 2) continue;
    const first = executions[0];
    const okAgain = !first.done && first.type === 'typed' && (RERUNNABLE.has(first.cmd) || first.risk === 'view') && executions.length === 2;
    if (!okAgain) problems.push(`${label} ran ${executions.length} times${first.done ? ' although the first run finished' : ''}`);
  }
  return problems;
}

/** Runs seeds [from, from + count). Calls onResult after each. */
export async function runMany({ from = 1, count = 10, noCommandLog = false, onResult = () => {} } = {}) {
  const results = [];
  for (let s = from; s < from + count; s++) {
    let res;
    try {
      res = await runScenario(scriptFor(s), { noCommandLog });
    } catch (e) {
      res = { seed: s, violations: [{ rule: 'harness', detail: String(e?.stack || e).slice(0, 300) }], facts: {} };
    }
    results.push(res);
    onResult(res);
  }
  return results;
}

export { confirms, fs, path };
