// "The team": every part of Alex Bot that runs on its own, with a traffic-light status.
// Shown in the app (Team panel) and in Telegram (/team).

const MIN = 60_000;

/** "just now", "3 min ago", "2 h ago" */
export function ago(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'never';
  if (ms < 45_000) return 'just now';
  if (ms < 90 * MIN) return `${Math.round(ms / MIN)} min ago`;
  if (ms < 48 * 60 * MIN) return `${Math.round(ms / (60 * MIN))} h ago`;
  return `${Math.round(ms / (24 * 60 * MIN))} days ago`;
}

/**
 * @returns {Array<{id, emoji, name, job, status: 'ok'|'warn'|'off'|'error', detail, lastAt}>}
 * ok = working, warn = working but needs attention, off = switched off on purpose, error = not working.
 */
export function teamStatus(bot, now = Date.now()) {
  const t = bot.trader;
  const s = t.settings();
  const mode = t.mode;
  const wallets = Object.keys(t.state.wallets).length;
  const last = (arr) => arr.reduce((m, x) => Math.max(m, x.t ?? 0), 0) || null;
  const lastCopy = last(t.state.history.filter((h) => h.mode === mode));
  const today = t.todayReport();
  const team = [];

  const feedOpen = bot.stream?.isOpen?.() ?? false;
  team.push({
    id: 'watcher',
    emoji: '👀',
    name: 'Watcher',
    job: "Listens to the blockchain for your traders' trades",
    status: !feedOpen ? 'error' : wallets ? 'ok' : 'warn',
    detail: !feedOpen ? 'Not connected to Solana right now (reconnecting…)' : wallets ? `Watching ${wallets} wallet${wallets === 1 ? '' : 's'} live` : 'Connected, but no wallets to watch yet',
    lastAt: bot.stream?.lastEventAt ?? null,
  });

  const blocked = t.blockedReason;
  team.push({
    id: 'copier',
    emoji: '⚡',
    name: 'Copier',
    job: 'Buys and sells when your traders do',
    status: blocked ? 'error' : t.state.paused ? 'warn' : today.lossLimitHit ? 'warn' : 'ok',
    detail: blocked ? `Stopped buying: ${blocked}` : t.state.paused ? 'Paused: not buying (sells are still copied)' : today.lossLimitHit ? 'Daily loss limit reached: no buys until tomorrow' : `Copying in ${mode === 'live' ? 'LIVE mode (real money)' : 'practice mode'}, ${s.buySol} SOL per buy`,
    lastAt: lastCopy,
  });

  const chase = s.maxChasePct > 0;
  const safety = Number(s.safetyChecks) !== 0;
  team.push({
    id: 'guard',
    emoji: '🛡',
    name: 'Guard',
    job: 'Checks every buy first: scam filter and no chasing',
    status: chase && safety ? 'ok' : chase || safety ? 'warn' : 'off',
    detail: `${safety ? 'Scam filter on' : 'Scam filter OFF'} · ${chase ? `no chasing over +${s.maxChasePct}%` : 'chasing allowed'} · ${today.skipped} skipped today`,
    lastAt: last((t.state.skips ?? []).filter((k) => k.mode === mode)),
  });

  const exits = [s.stopLossPct ? `stop-loss ${s.stopLossPct}%` : null, s.takeProfitPct ? `take-profit ${s.takeProfitPct}%` : null, s.trailingStopPct ? `trailing stop ${s.trailingStopPct}%` : null, Number(s.timeStopMin ?? 0) > 0 ? `time stop ${s.timeStopMin} min` : null].filter(Boolean);
  team.push({
    id: 'exits',
    emoji: '📉',
    name: 'Exit checker',
    job: 'Sells on your stop-loss, take-profit or trailing stop (every 20 s)',
    status: t.emergencyStop?.() ? 'off' : exits.length ? 'ok' : 'off',
    detail: t.emergencyStop?.() ? 'Stopped: the emergency stop is on (no automatic exit runs)' : exits.length ? exits.join(' · ') : 'Nothing to check: no stop-loss, take-profit or trailing stop set (Settings → Selling)',
    lastAt: t.lastExitCheckAt ?? null,
  });

  const recon = t.lastReconcileAt ?? null;
  team.push({
    id: 'missed',
    emoji: '🔍',
    name: 'Missed-sell checker',
    job: "Every 3 min: did a trader sell something while I wasn't looking?",
    status: recon && now - recon > 10 * MIN ? 'warn' : 'ok',
    detail: `${recon ? `Last check ${ago(now - recon)}` : 'Waiting for its first check'}${Number(s.copySells ?? 1) === 0 ? " · trader sells aren't copied (copysells 0)" : ''}`,
    lastAt: recon,
  });

  const dog = bot.watchdog;
  team.push({
    id: 'watchdog',
    emoji: '🐕',
    name: 'Watchdog',
    job: 'Tells you if the connection drops or the PC was asleep',
    status: !dog ? 'off' : dog.downSince ? 'warn' : 'ok',
    detail: !dog ? 'Not running' : dog.downSince ? `Live feed down since ${ago(now - dog.downSince)}` : 'All good',
    lastAt: dog?.lastTickAt ?? null,
  });

  const hour = t.summaryHour;
  team.push({
    id: 'reporter',
    emoji: '🌙',
    name: 'Reporter',
    job: 'Sends you a summary every evening (and in the morning, if you turn that on)',
    status: hour == null || hour < 0 ? 'off' : 'ok',
    detail: hour == null || hour < 0 ? 'Evening summary switched off' : `Next summary at ${String(hour).padStart(2, '0')}:00 (${t.timezone}) · or /today`,
    lastAt: null,
  });

  const tg = bot.tg;
  const tgOk = tg?.lastPollOkAt && now - tg.lastPollOkAt < 3 * MIN;
  team.push({
    id: 'telegram',
    emoji: '📱',
    name: 'Phone (Telegram)',
    job: 'Your phone app: alerts, buttons and chat',
    status: tg?.conflictAt ? 'error' : tgOk ? 'ok' : tg?.lastPollError ? 'error' : 'warn',
    detail: tg?.conflictAt ? 'Another Alex Bot is using this Telegram bot: close one of them' : tgOk ? 'Connected' : tg?.lastPollError ? `Can't reach Telegram (${String(tg.lastPollError).slice(0, 80)})` : 'Connecting…',
    lastAt: tg?.lastPollOkAt ?? null,
  });

  team.push({
    id: 'ai',
    emoji: '🧠',
    name: 'AI assistant',
    job: 'Answers your questions in the app and in Telegram',
    status: bot.ai ? 'ok' : 'off',
    detail: bot.ai ? `${bot.ai.label ?? bot.ai.provider ?? 'On'}: ready when you ask` : 'Off: add a Claude or Grok key to turn it on',
    lastAt: null,
  });

  return team;
}

const LIGHT = { ok: '🟢', warn: '🟡', off: '⚪', error: '🔴' };

/** The team as a Telegram message. */
export function teamText(bot, now = Date.now(), esc = (x) => x) {
  const team = teamStatus(bot, now);
  const working = team.filter((w) => w.status === 'ok' || w.status === 'warn').length;
  const lines = [`<b>🤖 Your team</b>: ${working} of ${team.length} working`, ''];
  for (const w of team) {
    lines.push(`${LIGHT[w.status]} ${w.emoji} <b>${esc(w.name)}</b>: ${esc(w.detail)}${w.lastAt ? ` <i>(${ago(now - w.lastAt)})</i>` : ''}`);
  }
  lines.push('', '<i>🟢 working · 🟡 needs a look · ⚪ switched off · 🔴 not working</i>');
  return lines.join('\n');
}
