// What happens at every start (roadmap R1.2, L1 + L10):
//  - the bot always starts in practice mode, whatever mode was saved (live positions keep being
//    managed: their sales use each position's own mode, see trader.js);
//  - a startup notice that says what was recovered goes into the durable outbox, saved in the same
//    disk save as the switch to practice, so a crash can't lose it or the fact that it was live;
//  - several starts before the notice was delivered become ONE notice ("Started 3 times since …");
//  - quick restarts with nothing changed, right after a delivered notice, are summed up in one
//    message instead of repeating the full notice. Anything important is never held back.
import { SALE_REFUSAL, SWITCH_REFUSAL, holdText } from './wallet-identity.js';

import { esc, modeLabel } from './format.js';

export const STARTUP_QUIET_MS = 10 * 60_000;
const MODES = ['practice', 'live'];

/**
 * Forces practice mode in the loaded state, before anything can trade. Never touches positions.
 * Returns what was there before.
 */
export function forcePracticeMode(data) {
  const saved = data.mode;
  data.mode = 'practice';
  return {
    previousMode: MODES.includes(saved) ? saved : null,
    unrecognizedMode: MODES.includes(saved) ? null : saved === undefined ? '(missing)' : String(saved).slice(0, 40),
  };
}

/** The facts the startup notice reports. Plain data: saved with the notice. */
export function startupFacts({ data, previousMode, unrecognizedMode, settings, createdWallet = null, warnings = [], hold = null }) {
  const count = (mode) => Object.keys(data.positions?.[mode] ?? {}).length;
  const live = count('live');
  const s = settings ?? {};
  const exits = [];
  if (s.stopLossPct > 0) exits.push(`stop-loss ${s.stopLossPct}%`);
  if (s.takeProfitPct > 0) exits.push(`take-profit +${s.takeProfitPct}%`);
  if (s.trailingStopPct > 0) exits.push(`trailing stop ${s.trailingStopPct}%`);
  if (s.ladderPct > 0) exits.push(`sell ${Number(s.ladderSellPct ?? 50) === 50 ? 'half' : `${s.ladderSellPct}%`} at +${s.ladderPct}%`);
  if (Number(s.timeStopMin ?? 0) > 0) exits.push(`time stop ${s.timeStopMin} min`); // v4.9.8
  return {
    mode: 'practice',
    previousMode,
    wasLive: previousMode === 'live',
    unrecognizedMode,
    positions: { practice: count('practice'), live },
    liveExits: live ? exits : [],
    paused: !!data.paused,
    emergencyStop: data.emergencyStop != null, // 4e (a damaged record counts as on)
    wallets: Object.keys(data.wallets ?? {}).length,
    createdWallet,
    warnings: [...warnings],
    hold: hold ? { kind: hold.kind, reasons: [...(hold.reasons ?? [hold.kind])] } : null, // R1.3 wallet-identity hold
  };
}

/** Facts that make a notice important: never held back by the quiet window. */
export function isImportant(f) {
  return f.wasLive || !!f.emergencyStop || !!f.unrecognizedMode || f.warnings.length > 0 || !!f.createdWallet || !!f.hold || !!f.holdEarlier;
}

/** Two starts with the same key have nothing new to report. */
export function factsKey(f) {
  const { mode, wasLive, unrecognizedMode, positions, liveExits, paused, wallets, createdWallet, warnings, hold = null, emergencyStop = false } = f;
  return JSON.stringify({ mode, wasLive, unrecognizedMode, positions, liveExits, paused, wallets, createdWallet, warnings, hold, ...(emergencyStop ? { emergencyStop } : {}) });
}

/** Merges the facts of an undelivered notice with a newer start's facts: nothing important is lost. */
function mergeFacts(old, now) {
  return {
    ...now,
    wasLive: !!(old?.wasLive || now.wasLive),
    previousMode: old?.wasLive ? 'live' : now.previousMode,
    unrecognizedMode: now.unrecognizedMode ?? old?.unrecognizedMode ?? null,
    createdWallet: now.createdWallet ?? old?.createdWallet ?? null,
    warnings: [...new Set([...(old?.warnings ?? []), ...now.warnings])],
    hold: now.hold ?? null,
    // A hold set at an earlier start of this notice is never lost by merging (R1.3).
    holdEarlier: now.hold ? null : (old?.hold ?? old?.holdEarlier ?? null),
  };
}

const clock = (ms, timezone) => {
  try {
    return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: timezone || undefined });
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
};

/** The notice text (HTML, like every bot message). */
export function renderStartupNotice(f, { starts = { count: 1, firstAt: null }, replacesMaybeSent = false, protections = '', timezone } = {}) {
  const lines = [`🤖 <b>Bot started</b> · ${modeLabel(f.mode)}`];
  if (starts.count > 1 && starts.firstAt) lines.push(`Started ${starts.count} times since ${clock(starts.firstAt, timezone)}.`);
  if (replacesMaybeSent) lines.push('<i>This replaces a start message that may already have reached you.</i>');
  if (f.wasLive) {
    lines.push(
      `⚠️ Before this restart you were in 💰 live mode. Every restart returns to practice. <b>${SWITCH_REFUSAL.split('.')[0]}.</b>`,
    );
  }
  if (f.unrecognizedMode) lines.push(`⚠️ The saved mode was not readable (${esc(f.unrecognizedMode)}), so I started in practice.`);
  lines.push(`Positions: ${f.positions.practice} practice · ${f.positions.live} live`);
  if (f.positions.live) {
    const n = f.positions.live;
    const exits = f.liveExits.length ? `, ${f.liveExits.join(', ')}` : '';
    // R1.3: never claims live positions are managed. They are watched; nothing is sold.
    lines.push(`Your ${n} live position${n === 1 ? ' is' : 's are'} watched (copied sells, missed-sell checks${exits}): you get an alert when one would sell. ${SALE_REFUSAL.split('.')[0]}.${f.liveExits.length ? '' : ' (Stop-loss and take-profit are off in your settings.)'}`);
  }
  if (f.hold) lines.push(`⛔ <b>Wallet check:</b> ${esc((f.hold.reasons ?? [f.hold.kind]).map(holdText).join('; '))}. Live positions are kept exactly as saved.`);
  else if (f.holdEarlier) lines.push(`⛔ At an earlier start: ${esc(holdText(f.holdEarlier.kind))} (cleared now).`);
  if (f.emergencyStop) lines.push('🛑 <b>The emergency stop is ON.</b> Nothing automatic runs (no copy buys, automatic exits, retries or AI actions). Manual sales one at a time. Only you can lift it: Status → ▶️ Resume automatic trading…, then confirm.');
  if (f.paused) lines.push('⏸ Buying is paused. /resume to copy buys again.');
  lines.push(`Copying ${f.wallets} wallet${f.wallets === 1 ? '' : 's'}.${f.wallets ? '' : ' Add one with /add ADDRESS name'}`);
  if (f.createdWallet) lines.push(`\n🆕 Created a new bot wallet:\n<code>${esc(f.createdWallet)}</code>\nSee /wallet for how to fund it and open it in Phantom.`);
  for (const w of f.warnings) lines.push(`⚠️ ${esc(w)}`);
  if (protections) lines.push(protections);
  lines.push('Use the buttons below 👇 or paste a wallet address to copy it.');
  return lines.join('\n');
}

/**
 * Puts this start's notice into the outbox (state.telegram), merging with an undelivered one, or
 * counts a quiet restart. Does not save: the caller saves it together with the switch to practice.
 * Returns { queued, merged, quiet }.
 */
export function queueStartupNotice(tg, facts, { now, markup = null, protections = '', timezone, quietMs = STARTUP_QUIET_MS } = {}) {
  if (!Array.isArray(tg.outbox)) tg.outbox = [];
  if (!tg.startup || typeof tg.startup !== 'object') tg.startup = {};
  const st = tg.startup;
  const key = factsKey(facts);
  const pending = tg.outbox.find((i) => i?.kind === 'startup');

  if (pending) {
    const merged = mergeFacts(pending.facts, facts);
    pending.starts = { count: (pending.starts?.count ?? 1) + 1, firstAt: pending.starts?.firstAt ?? pending.at ?? now };
    pending.replacesMaybeSent = !!(pending.replacesMaybeSent || pending.uncertain);
    pending.uncertain = false; // this is a new message; the line above says it may repeat an earlier one
    pending.facts = merged;
    pending.key = factsKey(merged);
    pending.at = now;
    pending.text = renderStartupNotice(merged, { starts: pending.starts, replacesMaybeSent: pending.replacesMaybeSent, protections, timezone });
    st.queuedAt = now;
    st.deliveredAt = null;
    return { queued: true, merged: true, quiet: false };
  }

  const last = st.delivered;
  if (!isImportant(facts) && last && now - last.at < quietMs && now >= last.at && last.key === key) {
    st.quiet = { count: (st.quiet?.count ?? 0) + 1, firstAt: st.quiet?.firstAt ?? now, key };
    return { queued: false, merged: false, quiet: true };
  }

  // A full notice. Restarts that were held back as "quiet" are counted into it.
  const extra = st.quiet?.count ?? 0;
  const starts = { count: 1 + extra, firstAt: extra ? st.quiet.firstAt : now };
  delete st.quiet;
  tg.outbox.push({
    kind: 'startup',
    text: renderStartupNotice(facts, { starts, protections, timezone }),
    ...(markup ? { markup } : {}),
    facts,
    key,
    starts,
    at: now,
    uncertain: false,
  });
  st.queuedAt = now;
  st.deliveredAt = null;
  return { queued: true, merged: false, quiet: false };
}

/**
 * Adds a warning that turned up after the notice was queued (e.g. the save failed). An important
 * warning is never held back: if this start was counted as quiet, a full notice is queued instead.
 */
export function addStartupWarning(tg, facts, warning, opts = {}) {
  facts.warnings.push(warning);
  const pending = Array.isArray(tg.outbox) ? tg.outbox.find((i) => i?.kind === 'startup') : null;
  if (pending) {
    pending.facts = { ...pending.facts, warnings: [...new Set([...(pending.facts?.warnings ?? []), warning])] };
    pending.key = factsKey(pending.facts);
    pending.text = renderStartupNotice(pending.facts, { starts: pending.starts, replacesMaybeSent: pending.replacesMaybeSent, protections: opts.protections, timezone: opts.timezone });
    return;
  }
  if (tg.startup?.quiet?.count) tg.startup.quiet.count -= 1; // this start is reported in full instead
  queueStartupNotice(tg, facts, opts);
}

/** "My start message from 14:02 never reached you": from a startup notice dropped after 24 hours. Clears it. */
export function takeDroppedWarning(tg, { timezone } = {}) {
  const d = tg.startup?.dropped;
  if (!d) return null;
  delete tg.startup.dropped;
  return `My start message from ${clock(d.queuedAt ?? d.at, timezone)} never reached you: Telegram couldn't be reached for 24 hours.`;
}

/** The one message for restarts that were held back. Null if there are none. */
export function takeQuietSummary(tg, { timezone } = {}) {
  const q = tg.startup?.quiet;
  if (!q?.count) return null;
  delete tg.startup.quiet;
  return `🔁 I restarted ${q.count} more time${q.count === 1 ? '' : 's'} since ${clock(q.firstAt, timezone)}. Nothing else changed: still 🧪 practice, same positions and wallets.`;
}

/** Read-only status for the dashboard: never claims a notice was delivered unless Telegram confirmed it. */
export function startupNoticeStatus(tg) {
  const st = tg?.startup ?? {};
  const pending = Array.isArray(tg?.outbox) && tg.outbox.some((i) => i?.kind === 'startup');
  return {
    queuedAt: st.queuedAt ?? null,
    deliveredAt: st.deliveredAt ?? null,
    pending,
    droppedAt: st.dropped?.at ?? null,
    quietRestarts: st.quiet?.count ?? 0,
  };
}
