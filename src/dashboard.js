// The local dashboard: a web page on http://localhost:3777 that only this computer can open.
// Other websites can't use it either: every API call needs a custom header (which browsers
// won't let other sites send) and the right Host (which blocks DNS-rebinding tricks).

import { STOP_RULES } from './emergency.js';
import { teamStatus } from './team.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTINGS, parseSetting, VERSION } from './config.js';
import { isAddress } from './base58.js';
import { secretToBase58 } from './wallet.js';
import { MODES } from './trader.js';
import { AI_PROVIDERS } from './ai.js';
import { updateEnvFile } from './envfile.js';
import { tripView, vsSummary } from './vs.js';
import { startupNoticeStatus } from './startup.js';
import { SWITCH_REFUSAL, SALE_REFUSAL, liveLocked, safetyStatus } from './wallet-identity.js';
import { runSellAll, sellAllStatus, activeSellAll, busyText, describe } from './sell-all.js';
import { finishReview } from './recovery.js';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sell-status.js': ['sell-status.js', 'text/javascript; charset=utf-8'],
  '/chat-log.js': ['chat-log.js', 'text/javascript; charset=utf-8'],
  '/money.js': ['money.js', 'text/javascript; charset=utf-8'],
  '/leaderboard.js': ['leaderboard.js', 'text/javascript; charset=utf-8'],
  '/ti-view.js': ['ti-view.js', 'text/javascript; charset=utf-8'],
  '/drafts.js': ['drafts.js', 'text/javascript; charset=utf-8'],
  '/profit-chart.js': ['profit-chart.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'],
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}
const fail = (message, status = 400, data = null) => {
  throw new HttpError(status, message, data);
};

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) {
        reject(new HttpError(413, 'Too much data'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, 'Bad JSON'));
      }
    });
    req.on('error', reject);
  });
}

function positionView(t, mode, p) {
  return {
    mode,
    mint: p.mint,
    symbol: p.symbol,
    name: p.name,
    source: p.source,
    sourceName: t.walletName(p.source),
    costSol: p.costSol,
    valueSol: p.lastValueSol ?? null,
    valueAt: p.lastValueAt ?? null,
    peakSol: p.peakSol ?? null,
    entryGapPct: p.entryGapPct ?? null,
    spark: p.spark ?? [],
    ladderDone: !!p.ladderDone,
    openedAt: p.openedAt,
  };
}

/** Numbers for the Overview screen: the profit line, per-coin profit, best trade, drawdown, Watcher counters. */
export function dashView(bot) {
  const t = bot.trader;
  const mode = t.mode;
  const stats = t.state.stats?.[mode] ?? { realizedSol: 0 };
  const hist = t.state.history.filter((x) => x.mode === mode);
  const byToken = {};
  const token = (mint, symbol) => (byToken[mint] ??= { mint, symbol: symbol ?? null, closedSol: 0, openSol: 0, open: false });
  let cum = 0;
  let best = null;
  const raw = [];
  for (const x of hist) {
    if (x.side !== 'sell' || !Number.isFinite(x.pnlSol)) continue;
    cum += x.pnlSol;
    raw.push({ t: x.t, v: cum });
    token(x.mint, x.symbol).closedSol += x.pnlSol;
    if (!best || x.pnlSol > best.pnlSol) best = { symbol: x.symbol ?? null, mint: x.mint, pnlSol: x.pnlSol };
  }
  // History keeps the last 300 entries; shift the line so it ends at the real total.
  const offset = (stats.realizedSol ?? 0) - cum;
  const first = hist[0]?.t ?? bot.startedAt ?? t.now();
  const curve = [{ t: first, v: offset }, ...raw.map((p) => ({ t: p.t, v: p.v + offset }))].slice(-200);
  let peak = -Infinity;
  let maxDrawdownSol = 0;
  for (const p of curve) {
    peak = Math.max(peak, p.v);
    maxDrawdownSol = Math.min(maxDrawdownSol, p.v - peak);
  }
  let openCostSol = 0;
  let openValueSol = 0;
  let unpriced = 0;
  for (const p of t.positionsList(mode)) {
    openCostSol += p.costSol;
    const tk = token(p.mint, p.symbol);
    tk.open = true;
    if (p.lastValueSol == null) unpriced++;
    else {
      openValueSol += p.lastValueSol;
      tk.openSol += p.lastValueSol - p.costSol;
    }
  }
  const tokens = Object.values(byToken)
    .map((x) => ({ ...x, pnlSol: x.closedSol + x.openSol }))
    .sort((a, b) => Math.abs(b.pnlSol) - Math.abs(a.pnlSol))
    .slice(0, 14);
  // Copy cost: how much worse our buys were than the trader's (price and delay).
  const copied = hist.filter((x) => x.side === 'buy' && Number.isFinite(x.gapPct));
  const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const perWallet = {};
  for (const x of copied) (perWallet[x.source] ??= []).push(x);
  const copyCost = {
    trades: copied.length,
    avgGapPct: avg(copied.map((x) => x.gapPct)),
    avgLagSec: avg(copied.map((x) => x.lagSec).filter(Number.isFinite)),
    perTradeSol: avg(copied.map((x) => ((x.sol ?? 0) * x.gapPct) / 100)),
    wallets: Object.entries(perWallet)
      .map(([address, xs]) => ({ address, name: t.walletName(address), trades: xs.length, avgGapPct: avg(xs.map((x) => x.gapPct)), avgLagSec: avg(xs.map((x) => x.lagSec).filter(Number.isFinite)) }))
      .sort((a, b) => b.avgGapPct - a.avgGapPct),
  };
  return {
    startedAt: bot.startedAt ?? null,
    copyCost,
    curve,
    realizedSol: stats.realizedSol ?? 0,
    maxDrawdownSol,
    best,
    openCostSol,
    openValueSol,
    unpriced,
    tokens,
    seen: { ...(t.counters ?? { txSeen: 0, tradesSeen: 0 }) },
    activity: { ...(t.walletActivity ?? {}) },
  };
}

/** Runs the wallet check and shapes it for the report card. */
async function reportFor(bot, address) {
  const r = await bot.toolbox.run('check_wallet', { address });
  if (r.error) throw new Error(r.error);
  return {
    address,
    card: r.report_card,
    lookedBackHours: r.looked_back_hours,
    tradesFound: r.trades_found,
    buys: r.buys,
    sells: r.sells,
    lastTrade: r.last_trade,
    averageBuySol: r.average_buy_sol,
    couldNotRead: r.could_not_read,
    alreadyCopied: r.already_copied,
    trips: (r.round_trips ?? []).slice(0, 6),
  };
}

function lastTrade(t, address) {
  for (let i = t.state.history.length - 1; i >= 0; i--) {
    const h = t.state.history[i];
    if (h.source === address) return { side: h.side, symbol: h.symbol, mint: h.mint, t: h.t, pnlSol: h.pnlSol ?? null };
  }
  return null;
}

/**
 * v4.9.0: the Rug shield as the dashboard shows it (read-only): which checks are on, what they blocked
 * today, traders paused for a rug, whether the app window should keep the screen on, and the last sleep.
 */
export function rugView(bot) {
  const t = bot.trader;
  const s = t.settings();
  const today = t.today();
  const blocked = {};
  let blockedTotal = 0;
  for (const k of t.state.skips ?? []) {
    if (k?.mode !== t.mode || typeof k.kind !== 'string' || !k.kind.startsWith('rug-') || t.dayOf(k.t) !== today) continue;
    const kind = k.kind.slice(4);
    blocked[kind] = (blocked[kind] ?? 0) + 1;
    blockedTotal++;
  }
  const n = (v) => Number(v ?? 0);
  return {
    on: n(s.rugGuard) !== 0,
    checks: {
      wash: n(s.rugGuard) && n(s.washMaxPct) > 0 ? n(s.washMaxPct) : 0,
      topUp: n(s.rugGuard) && n(s.bagMaxX) > 0 ? n(s.bagMaxX) : 0,
      insiderBag: n(s.rugGuard) && n(s.bagMaxSupplyPct) > 0 ? n(s.bagMaxSupplyPct) : 0,
      minPool: n(s.rugGuard) && n(s.minPoolSol) > 0 ? n(s.minPoolSol) : 0,
      poolShare: n(s.rugGuard) && n(s.maxPoolSharePct) > 0 ? n(s.maxPoolSharePct) : 0,
      traderMaxOpen: n(s.traderMaxOpen),
      traderMaxSol: n(s.traderMaxSol),
      crashExit: n(s.crashExitPct),
      pauseAfterLoss: n(s.rugPauseLossPct),
      sellOthers: n(s.rugSellOthers) !== 0,
      rugcheck: n(s.rugGuard) !== 0 && n(s.rugcheck) !== 0 && !!t.rugcheck,
    },
    blockedToday: blocked,
    blockedTotal,
    paused: Object.entries(t.state.wallets)
      .filter(([, w]) => w.paused && w.pausedWhy === 'rug')
      .map(([address, w]) => ({ address, name: w.name, at: w.rugAt ?? w.pausedAt ?? null, why: w.rugWhy ?? null })),
    // v4.9.5: wallets with the first-entry rule, their wins and whether the win cap stopped them.
    firstEntry: Object.entries(t.state.wallets)
      .filter(([, w]) => w.firstEntry)
      .map(([address, w]) => ({ address, name: w.name, wins: w.feWins ?? 0, cap: t.firstEntryCap(), stopped: !!w.paused && w.pausedWhy === 'wincap' })),
    keepAwake: { wanted: n(s.keepAwake) !== 0 },
    sleepGap: t.sleepGap ?? null,
  };
}

export function botView(bot, ctx) {
  const t = bot.trader;
  const s = t.settings();
  const d = t.daily();
  const losing = new Set(t.losingWallets().map((w) => w.address));
  return {
    mode: t.mode,
    paused: t.state.paused,
    emergencyStop: t.emergencyStop() ? { at: t.emergencyStop().at, source: t.emergencyStop().source ?? null, rules: STOP_RULES, ...t.resumeSummary() } : null,
    feed: bot.stream.isOpen(),
    now: t.now(),
    telegram: { username: bot.tg.me?.username ?? null },
    wallet: { address: bot.keypair.address, balanceSol: t.solBalance != null ? Number(t.solBalance) / 1e9 : null },
    solPriceUsd: t.solPriceUsd,
    spentToday: d.spent[t.mode],
    settings: Object.entries(SETTINGS).map(([name, def]) => ({ name, label: def.label, short: def.short, hint: def.hint, group: def.group, toggle: !!def.toggle, value: s[def.key], min: def.min, max: def.max, int: !!def.int })),
    wallets: Object.entries(t.state.wallets).map(([address, w]) => ({
      address,
      name: w.name,
      addedAt: w.addedAt,
      fomo: (w.tokenAccounts ?? []).length > 0,
      last: lastTrade(t, address),
      score: t.state.walletStats?.[t.mode]?.[address] ?? null,
      losing: losing.has(address),
      buySol: w.buySol ?? null,
      chasePct: w.maxChasePct ?? null, // v4.9.6: its own price limit (null = the normal one)
      coinRules: t.coinRulesFor(address), // v4.15.0: { pools, mcap, mcapMin }, null = the normal setting
      exitRule: t.exitRuleFor(address), // v4.16.0: its own take-profit { at, share, trail }, null = the normal one
      paused: !!w.paused,
      pausedWhy: w.pausedWhy ?? null, // v4.9.0: 'rug' = paused by the rug shield; v4.9.5: 'wincap' = by the first-entry rule
      rugWhy: w.rugWhy ?? null,
      firstEntry: !!w.firstEntry, // v4.9.5 first-entry rule, its closed wins and the cap
      feWins: w.feWins ?? 0,
      winCap: t.firstEntryCap(),
      size: t.buySizeFor(t.mode, address),
      open: MODES.reduce((n, m) => n + t.positionsList(m).filter((p) => p.source === address).length, 0),
    })),
    positions: Object.fromEntries(MODES.map((m) => [m, t.positionsList(m).map((p) => positionView(t, m, p))])),
    stats: t.state.stats,
    history: t.state.history.slice(-40).reverse(),
    skips: (t.state.skips ?? []).slice(-20).reverse(),
    notices: (t.state.notices ?? []).slice(-20), // v4.9.5: lines for the chat (the win cap), oldest first
    // Bot vs trader, per mode: the last finished coins (newest first) and the totals.
    vs: Object.fromEntries(
      MODES.map((m) => {
        const trips = t.state.trips?.[m] ?? [];
        return [m, { trips: trips.slice(-20).reverse().map((x) => tripView(x, t.walletName(x.source))), sum: vsSummary(trips) }];
      }),
    ),
    today: t.todayReport(),
    // R1.2: read-only. Never says a startup notice was delivered unless Telegram confirmed it.
    startupNotice: startupNoticeStatus(bot.store?.data?.telegram),
    rug: rugView(bot), // v4.9.0 Rug shield (read-only)
    safety: safetyStatus(t.state), // R1.3: read-only (the lock, holds, markers, blocked exits, quarantine)
    // R2/R3: saving problems and a stop of all trading (another program changed state.json, or a
    // restored state waits for your review).
    storage: { saveFail: bot.store.saveFail ? { since: bot.store.saveFail.since, count: bot.store.saveFail.count, error: bot.store.saveFail.error } : null, tradingStop: bot.store.tradingStop, recoveryReview: bot.store.recoveryReview ?? null },
    team: teamStatus(bot),
    dash: dashView(bot),
    pc: { windows: !!ctx.isWindows },
    ai: {
      on: !!bot.ai,
      provider: bot.ai?.provider ?? null,
      label: bot.ai?.label ?? null,
      model: bot.ai?.model ?? null,
      providers: Object.fromEntries(Object.entries(AI_PROVIDERS).map(([k, p]) => [k, { label: p.label, keyUrl: p.keyUrl, keyHint: p.keyHint }])),
    },
  };
}

async function route(ctx, method, pathname, body) {
  const bot = ctx.bot;
  const t = bot?.trader;
  const needBot = () => bot || fail('The bot is not running yet. Finish the setup first.', 409);

  if (method === 'GET' && pathname === '/api/ping') return { ok: true, app: 'alex-bot', root: ctx.rootDir, running: !!bot };
  if (method === 'GET' && pathname === '/api/state') {
    if (!bot) return { setupDone: false, version: VERSION, starting: !!ctx.starting, setup: ctx.setup.view(), error: ctx.startError ?? null, ...(ctx.safeStop ? { safeStop: { reason: ctx.safeStop.reason, text: ctx.safeStop.text.replace(/<[^>]+>/g, '') } } : {}), ...(ctx.recovery ? { recovery: { readOnly: !!ctx.recovery.readOnly, reason: ctx.recovery.reason ?? null, preserved: ctx.recovery.preserved ?? null } } : {}), ...(ctx.lockRefused ? { lockRefused: true } : {}) };
    return { setupDone: true, version: VERSION, ...botView(bot, ctx) };
  }
  // R3 recovery (no bot: a safe stop with recovery). Read-only list of candidates.
  if (method === 'GET' && pathname === '/api/recovery') {
    if (!ctx.recovery) fail('Nothing to recover.', 404);
    return { readOnly: !!ctx.recovery.readOnly, reason: ctx.recovery.reason ?? null, preserved: ctx.recovery.preserved ?? null, candidates: ctx.recoveryCandidates() };
  }
  if (method !== 'POST') fail('Not found', 404);

  switch (pathname) {
    // ---------------- R3 recovery
    case '/api/recovery/restore': {
      if (!ctx.recovery) fail('Nothing to recover.');
      if (body.confirm !== true) fail('Confirm the restore first.');
      const marker = await ctx.restore({ file: String(body.file ?? ''), sha256: String(body.sha256 ?? '') });
      return { restored: marker.restoredFrom, review: true };
    }
    case '/api/recovery/review': {
      // Read only: each position as restored, with the wallet's actual balance read from the chain.
      const b = needBot();
      if (!b.store.recoveryReview) fail('There is no review waiting.');
      const rows = [];
      for (const mode of ['live', 'practice']) {
        for (const p of b.trader.positionsList(mode)) {
          let actual = null;
          let note = null;
          if (mode === 'practice') note = 'practice (paper): nothing on the chain';
          else {
            try {
              actual = (await b.rpc.getTokenBalance(b.keypair.address, p.mint)).amount.toString();
            } catch (e) {
              note = `couldn't read the balance (${e.message})`;
            }
          }
          rows.push({ mode, mint: p.mint, symbol: p.symbol ?? null, decimals: p.decimals, recorded: String(p.amount), actual, note });
        }
      }
      return { label: reviewLabel(rows), restoredFrom: b.store.recoveryReview.restoredFrom, rows };
    }
    case '/api/recovery/finish-review': {
      const b = needBot();
      if (!b.store.recoveryReview) fail('There is no review waiting.');
      if (body.confirm !== true) fail('Confirm that you reviewed the positions first.');
      finishReview(ctx.dataDir());
      b.store.recoveryReview = null;
      ctx.log.info('Recovery review finished: trading resumes');
      b.tg.send('✅ Review finished. Trading resumes (the restored positions are managed again).').catch(() => {});
      return { ok: true };
    }
    // ---------------- first-run setup
    case '/api/setup/telegram':
      return ctx.setup.checkTelegram(body.token);
    case '/api/setup/owner':
      return ctx.setup.confirmOwner(body.id);
    case '/api/setup/helius':
      return ctx.setup.checkHelius(body.key);
    case '/api/setup/jupiter':
      if (body.skip) return ctx.setup.skipJupiter(), { skipped: true };
      return ctx.setup.checkJupiter(body.key);
    case '/api/setup/finish':
      if (!ctx.setup.ready()) fail('Finish all the steps first.');
      await ctx.finishSetup();
      return { ok: true };

    // ---------------- dashboard actions
    case '/api/wallets/add': {
      needBot();
      const address = String(body.address ?? '').trim();
      if (!isAddress(address)) fail("That doesn't look like a Solana wallet address.");
      if (address === bot.keypair.address) fail("That is the bot's own wallet.");
      let name = String(body.name ?? '').trim().slice(0, 30);
      if (!name) name = bot.commands.nextName();
      const clash = t.findWallet(name);
      if (clash && clash !== address) fail(`The name "${name}" is already used.`);
      if (!t.state.wallets[address] && Object.keys(t.state.wallets).length >= 25) fail('You are already copying 25 wallets.');
      await t.addWallet(address, name);
      return { ok: true };
    }
    case '/api/wallets/size':
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      try {
        return { buySol: t.setWalletBuySol(body.address, body.sol) };
      } catch (e) {
        fail(e.message);
      }
      break;
    case '/api/wallets/coinrules':
      // v4.15.0: one wallet's own coin rules: pools true/false/null (null = normal), mcap and mcapMin in SOL (0 = normal).
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      try {
        return t.setWalletCoinRules(body.address, { pools: body.pools, mcap: body.mcap, mcapMin: body.mcapMin });
      } catch (e) {
        fail(e.message);
      }
      break;
    case '/api/wallets/exit':
      // v4.16.0: one wallet's own take-profit: { rule: { at, share, trail } } in %, or { rule: null } = the normal one.
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      if (body.rule === undefined || (body.rule !== null && typeof body.rule !== 'object')) fail('Give a rule, or null for the normal take-profit.');
      try {
        return { exitRule: t.setWalletExit(body.address, body.rule) };
      } catch (e) {
        fail(e.message);
      }
      break;
    case '/api/wallets/chase':
      // v4.9.6: one wallet's own price limit (0 or empty = the normal one).
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      try {
        return { chasePct: t.setWalletChasePct(body.address, body.pct) };
      } catch (e) {
        fail(e.message);
      }
      break;
    case '/api/wallets/rename':
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      try {
        return { name: t.renameWallet(body.address, body.name) };
      } catch (e) {
        fail(e.message);
      }
      break;
    case '/api/wallets/resume':
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      t.resumeWallet(body.address);
      return { ok: true };
    case '/api/wallets/first-entry':
      // v4.9.5: the first-entry rule for one wallet, on or off.
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      return { ok: true, on: t.setFirstEntry(body.address, !!body.on) };
    case '/api/wallets/report': {
      // The check reads up to 50 transactions and can take a minute on a free Helius plan. Long requests
      // can be cut by antivirus web filters, so it runs in the background and the screen asks for the
      // result every few seconds ({ status: 'running' | 'done' | 'error' }).
      needBot();
      const address = String(body.address ?? '').trim();
      if (!isAddress(address)) fail("That doesn't look like a Solana wallet address.");
      const jobs = (ctx.reportJobs ??= new Map());
      for (const [a, j] of jobs) if (Date.now() - j.startedAt > 15 * 60_000) jobs.delete(a);
      let job = jobs.get(address);
      if (!job || (body.fresh && job.status !== 'running')) {
        job = { status: 'running', startedAt: Date.now() };
        jobs.set(address, job);
        reportFor(bot, address).then(
          (data) => Object.assign(job, { status: 'done', data }),
          (e) => Object.assign(job, { status: 'error', error: e.message }),
        );
      }
      if (body.wait) await Promise.race([new Promise((r) => { const iv = setInterval(() => job.status !== 'running' && (clearInterval(iv), r()), 50); }), new Promise((r) => setTimeout(r, Number(body.wait)))]);
      if (job.status === 'error') return { status: 'error', error: job.error };
      if (job.status === 'done') return { status: 'done', ...job.data };
      return { status: 'running', seconds: Math.round((Date.now() - job.startedAt) / 1000) };
    }
    case '/api/ti/export': {
      // Trader Intelligence: the Excel workbook (also saved under data/ti/exports). Read-only.
      needBot();
      if (!bot.ti) fail('Trader Intelligence is not running.', 409);
      const x = await bot.ti.exportXlsx();
      return { download: { name: x.name, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: x.data } };
    }
    case '/api/ti/alerts': {
      // Trader Intelligence: alerts and their (read-only) thresholds. Nothing here changes copying.
      needBot();
      if (!bot.ti) fail('Trader Intelligence is not running.', 409);
      return bot.ti.alertsView();
    }
    case '/api/ti/portfolio': {
      needBot();
      if (!bot.ti) fail('Trader Intelligence is not running.', 409);
      return await bot.ti.portfolioView();
    }
    case '/api/ti/week': {
      // Trader Intelligence: the saved weekly snapshots, read-only.
      needBot();
      if (!bot.ti) fail('Trader Intelligence is not running.', 409);
      if (body.key != null && !/^\d{4}-W\d{2}$/.test(String(body.key))) fail('That is not a week (YYYY-Www).', 400);
      return bot.ti.weekView(body.key ?? null);
    }
    case '/api/ti/leaderboard': {
      // Trader Intelligence: read-only. Nothing here can change trading.
      needBot();
      if (!bot.ti) fail('Trader Intelligence is not running.', 409);
      return await bot.ti.refresh({ force: !!body.fresh });
    }
    case '/api/wallets/remove':
      needBot();
      if (!t.state.wallets[body.address]) fail('Wallet not found.');
      t.removeWallet(body.address);
      return { ok: true };
    case '/api/sell': {
      needBot();
      const mode = MODES.includes(body.mode) ? body.mode : fail('Bad mode');
      if (liveLocked(mode)) {
        // R1.3 live lock: recorded as a refused manual sale; nothing is sold.
        const mints = body.mint === 'all' ? t.positionsList(mode).map((p) => p.mint) : [body.mint];
        for (const m of mints) await t.blockLiveSale(m, 1, 'you asked to sell it from the dashboard', { kind: 'manual', source: 'dashboard' });
        fail(SALE_REFUSAL);
      }
      // 4e: during an emergency stop: one position at a time, and the page's confirmation must name this stop.
      const stop = t.emergencyStop();
      if (stop) {
        if (body.mint === 'all') fail('The emergency stop is on: sell positions one at a time (each with its own confirmation). Nothing was sold.', 409);
        if (body.manualDuringStop !== true || Number(body.stopAt) !== stop.at) fail('The emergency stop is on: confirm this manual sale on the page first. Nothing was sold.', 409);
        const why = t.takeManualConfirm(body.confirmId, { mode, mint: body.mint, openedAt: body.openedAt });
        if (why) fail(`${why} Nothing was sold.`, 409);
      }
      // R2/R3: all trading stopped (another program changed state.json, or a review is waiting).
      if (t.store.tradingStop) fail(`Nothing was sold: ${t.store.tradingStop}.`);
      // L19 (R1.3): a single dashboard sale is bound to the exact position it was shown for (openedAt,
      // and buyTx when given), checked again after any sale of the same coin has finished (`expect`).
      // "Sell all" (the dashboard's own button, the panic button, an AI-prepared button) is one
      // operation run by sell-all.js: one at a time per mode (shared with Telegram), positions fixed
      // when it arrives, each checked again before and during its sale, and an exact report.
      const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
      if (body.mint === 'all') {
        const shown = Array.isArray(body.positions) ? body.positions : null;
        const coins = (shown ?? []).map((c) => ({
          mint: String(c?.mint ?? ''),
          ...(c?.symbol ? { symbol: String(c.symbol) } : {}),
          openedAt: c?.openedAt != null ? Number(c.openedAt) : null,
          ...(c?.buyTx !== undefined ? { buyTx: c.buyTx ?? null } : {}),
        }));
        const summarize = (report, op) => {
          const sold = report.sold.length;
          let first;
          if (shown) {
            const skipped = [...report.alreadyClosed, ...report.reopened].filter((x) => x.when === 'before confirmation').length;
            const notIncluded = report.notIncluded.length;
            first = `Sold ${sold} of the ${plural(shown.length, 'position', 'positions')} shown in that answer.`;
            if (skipped) first += ` ${plural(skipped, 'was', 'were')} already closed or bought again since, so I left ${skipped === 1 ? 'it' : 'them'} alone.`;
            first += ` Newer positions were not included: ${plural(notIncluded, 'position opened', 'positions opened')} after that answer ${notIncluded === 1 ? 'is' : 'are'} still open.`;
          } else {
            first = op.total ? `Sold ${sold} of the ${plural(op.total, 'position', 'positions')} open.` : 'Nothing was open, so nothing was sold.';
          }
          return describe(report, { first });
        };
        const run = await runSellAll({ t, mode, scope: shown ? 'bound' : 'open-now', coins, reason: 'you sold it from the dashboard', source: 'dashboard', requestId: body.requestId ?? null, summarize });
        if (run.refused) fail(run.message);
        if (run.busy) fail(busyText(run.active), 409, { inProgress: run.active });
        const { op, report } = run;
        const sold = report.sold.length;
        const skipped = shown ? [...report.alreadyClosed, ...report.reopened].filter((x) => x.when === 'before confirmation').length : 0;
        const message = op.message;
        return {
          id: op.id,
          requestId: op.requestId,
          state: op.state,
          sold,
          tried: op.total,
          ...(skipped ? { skipped } : {}),
          ...(shown ? { shown: shown.length, notIncluded: report.notIncluded.length } : {}),
          message,
          report,
        };
      }
      const p = t.book(mode)[body.mint] ?? fail('That position is already closed.');
      if (body.openedAt == null) fail("This sell button isn't tied to one position (it's from before an update). Nothing was sold. Refresh the page and try again.");
      const bound = (c, q) => !!q && c?.openedAt != null && Number(c.openedAt) === q.openedAt && (c.buyTx === undefined || (c.buyTx ?? null) === (q.buyTx ?? null));
      if (!bound(body, p)) fail('That position is closed, and the coin was bought again since. Nothing was sold.');
      const expect = { openedAt: p.openedAt, ...(body.buyTx !== undefined ? { buyTx: body.buyTx ?? null } : {}) };
      const res = await t.sellPosition(mode, p.mint, 1, 'you sold it from the dashboard', { retries: 2, expect });
      if (res?.expectFailed === 'closed') fail('That position was closed by another sale while this one waited. Nothing was sold.');
      if (res?.expectFailed === 'reopened') fail('That position is closed, and the coin was bought again since. Nothing was sold.');
      return { sold: res ? 1 : 0, tried: 1 };
    }
    case '/api/sell-all/status': {
      // The state of a "Sell all" operation, by the request ID the page sent (kept in the page's
      // storage across a refresh), or the one running in a mode. Memory only: after a restart the bot
      // doesn't know the request, and botStartedAt is different.
      const bot = needBot();
      const t = bot.trader;
      const mode = MODES.includes(body.mode) ? body.mode : null;
      return {
        botStartedAt: bot.startedAt ?? null,
        operation: body.requestId ? sellAllStatus(t, { requestId: body.requestId }) : null,
        active: mode ? activeSellAll(t, mode) : null,
      };
    }
    case '/api/pause':
      needBot();
      t.setPaused(!!body.paused);
      return { ok: true, ...(t.emergencyStop() && !body.paused ? { emergencyStop: true, note: 'The emergency stop is still on: resuming buys does not lift it.' } : {}) };
    // ---------------- 4e emergency stop
    case '/api/emergency-stop': {
      const b = needBot();
      const r = b.trader.startEmergencyStop({ source: 'dashboard' });
      if (!r.already && b.commands) Promise.resolve(b.commands.reply(b.commands.stopNoticeText(r, r.cancelledApprovals ?? 0))).catch(() => {});
      return { ok: true, already: r.already, saved: r.saved, cancelledApprovals: r.cancelledApprovals ?? 0, at: r.stop.at };
    }
    case '/api/sell/confirm': {
      // 4e: a single-use, 10-minute confirmation for one manual sale during the emergency stop.
      const b = needBot();
      const mode = MODES.includes(body.mode) ? body.mode : fail('Bad mode');
      const p = b.trader.book(mode)[body.mint] ?? fail('That position is already closed.');
      if (Number(body.openedAt) !== p.openedAt) fail('That position is closed, and the coin was bought again since. Nothing was sold.');
      const c = b.trader.createManualConfirm({ mode, mint: p.mint, openedAt: p.openedAt });
      if (!c) fail('The emergency stop is not on.');
      return c;
    }
    case '/api/emergency-stop/offer': {
      const b = needBot();
      const offer = b.trader.offerResume();
      if (!offer) fail('The emergency stop is not on.');
      return offer;
    }
    case '/api/emergency-stop/resume': {
      const b = needBot();
      if (body.confirm !== true) fail('Confirm that you want to resume all automatic trading first.');
      const r = b.trader.resumeFromStop(String(body.id ?? ''));
      if (r.error) fail(r.error, 409);
      b.tg.send('▶️ Emergency stop lifted from the dashboard. Copy buys, automatic exits and AI actions work again.').catch(() => {});
      return { ok: true };
    }
    case '/api/settings': {
      needBot();
      const errors = [];
      const updates = {};
      for (const [name, raw] of Object.entries(body.values ?? {})) {
        const r = parseSetting(name, raw);
        if (r.error) errors.push(r.error);
        else updates[r.key] = r.value;
      }
      if (errors.length) fail(errors.join('. '));
      Object.assign(t.state.overrides, updates);
      t.store.save();
      return { ok: true };
    }
    case '/api/mode': {
      needBot();
      if (body.mode === 'practice') {
        t.setMode('practice');
        return { ok: true };
      }
      if (body.mode !== 'live') fail('Bad mode');
      if (body.confirm !== true) fail('Please confirm first.');
      fail(SWITCH_REFUSAL); // R1.3 live lock: nothing is checked or switched
    }
    case '/api/positions/values': {
      needBot();
      // Prices less than 15 s old (e.g. from the stop-loss check) are reused instead of asking Jupiter again.
      await Promise.all(MODES.flatMap((m) => t.positionsList(m).map((p) => t.positionValue(p, { maxAgeMs: 15_000 }).catch(() => null))));
      t.store.save();
      return { ok: true };
    }
    case '/api/balance':
      needBot();
      return t.liveCheck();
    case '/api/wallet/key':
      needBot();
      if (body.confirm !== true) fail('Please confirm first.');
      return { address: bot.keypair.address, privateKey: secretToBase58(bot.keypair) };

    // ---------------- chat brain (Claude / Grok)
    case '/api/ai/setup': {
      needBot();
      const provider = String(body.provider ?? '');
      const key = String(body.key ?? '').trim();
      if (!AI_PROVIDERS[provider]) fail('Pick Claude or Grok.');
      if (key.length < 20) fail(`Paste the whole API key (it ${AI_PROVIDERS[provider].keyHint}).`);
      const previous = bot.ai;
      const agent = bot.setAi({ provider, apiKey: key, baseUrl: ctx.aiBaseUrl || undefined });
      try {
        await agent.test();
      } catch (e) {
        bot.ai = previous;
        fail(e.message);
      }
      updateEnvFile(ctx.envFile, ctx.templateFile, { AI_PROVIDER: provider, AI_API_KEY: key, AI_MODEL: '' });
      return { ok: true, label: agent.label };
    }
    case '/api/ai/off':
      needBot();
      bot.setAi({});
      updateEnvFile(ctx.envFile, ctx.templateFile, { AI_API_KEY: '' });
      return { ok: true };
    case '/api/ai/chat': {
      needBot();
      if (!bot.ai) fail('Chat is off. Add an AI key first.');
      const text = String(body.text ?? '').trim();
      if (!text) fail('Type a message first.');
      const reply = await bot.ai.chat('app', text);
      // L19 (R1.3): bind AI-prepared sell buttons to the positions open now.
      for (const a of reply.actions ?? []) {
        if (a.kind === 'sell' && t.book(a.mode)?.[a.mint]) Object.assign(a, { openedAt: t.book(a.mode)[a.mint].openedAt, buyTx: t.book(a.mode)[a.mint].buyTx ?? null });
        if (a.kind === 'sell_all' && MODES.includes(a.mode)) a.positions = t.positionsList(a.mode).map((p) => ({ mint: p.mint, openedAt: p.openedAt, buyTx: p.buyTx ?? null }));
      }
      return reply;
    }
    case '/api/ai/approve': {
      // Step 1: your tap on an AI-proposed change (or "No"). Runs exactly the change shown, once.
      needBot();
      if (!bot.toolbox) fail('Chat is not ready yet.');
      const id = String(body.id ?? '');
      if (body.approve !== true) return { ok: true, message: bot.toolbox.decline(id).message };
      const r = await bot.toolbox.approve(id);
      if (r.error) fail(r.error);
      return { ok: true, message: `Done: ${r.summary}.` };
    }
    case '/api/ai/reset':
      needBot();
      bot.ai?.reset('app');
      return { ok: true };

    // ---------------- the app itself
    case '/api/quit':
      setTimeout(() => ctx.quit?.(), 200);
      return { ok: true };

    default:
      fail('Not found', 404);
  }
}

/** W4: the review's first line says what was actually compared (live: the chain; practice: nothing). */
export function reviewLabel(rows) {
  return rows.some((r) => r.mode === 'live')
    ? 'Live positions are compared with the actual wallet balances read from the chain. Practice positions are paper only. Nothing here creates positions or trades.'
    : 'These positions are practice (paper) only: there is nothing on the chain to compare. Nothing here creates positions or trades.';
}

export const SETUP_REFUSED = "Alex Bot stopped safely (or is already set up). Setup isn't available now: finish recovery or close the other copy first.";

/**
 * S: is this a setup request that must be refused now? Returns null (let it through) or
 * { route, reason }. A path that can't be decoded counts as a setup request (refused unless setup
 * is allowed). Fails closed: without ctx.setupAllowed, setup is refused.
 */
export function setupGate(ctx, rawUrl) {
  const raw = String(rawUrl ?? '');
  // Every reading of the path that the server (the URL parser) or a lenient reader could use:
  // the raw path, and the URL parser's own result; each decoded, lower-cased, with "." and ".."
  // resolved both with empty segments kept (as the URL parser does) and with repeated slashes merged.
  const readings = [raw.split(/[?#]/)[0]];
  try {
    readings.push(new URL(raw, 'http://x').pathname);
  } catch {
    readings.push(null);
  }
  let undecodable = false;
  const forms = [];
  for (const r of readings) {
    if (r === null) {
      undecodable = true;
      continue;
    }
    let p = r;
    for (let i = 0; i < 3; i++) {
      try {
        const d = decodeURIComponent(p);
        if (d === p) break;
        p = d;
      } catch {
        undecodable = true;
        break;
      }
    }
    p = p.toLowerCase().replace(/\\/g, '/');
    for (const merge of [false, true]) {
      const segs = [];
      for (const seg of (merge ? p.replace(/\/+/g, '/') : p).split('/').slice(1)) {
        if (seg === '..') segs.pop();
        else if (seg !== '.') segs.push(seg);
      }
      forms.push(`/${segs.join('/')}`);
    }
  }
  const hit = forms.find((f) => /(^|\/)api\/+setup(\/|$)/.test(f));
  if (!undecodable && !hit) return null;
  const allowed = typeof ctx.setupAllowed === 'function' ? ctx.setupAllowed() : { ok: false, reason: 'unknown' };
  if (allowed.ok) return null;
  const route = hit ? (hit.match(/api\/+setup(\/+[a-z]*)?/)?.[0].replace(/\/+/g, '/') ?? 'api/setup') : 'undecodable path';
  return { route: route.slice(0, 40), reason: allowed.reason };
}

export function createDashboardServer(ctx) {
  const server = http.createServer(async (req, res) => {
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    try {
      const port = server.address()?.port;
      const host = String(req.headers.host ?? '').toLowerCase();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, { error: 'Forbidden' });
      // S: setup requests only in first-run mode. Checked on the raw path, before any handler is
      // matched and before the body is read, so slashes, letter case, escapes or a query can't slip by.
      const gate = setupGate(ctx, req.url);
      if (gate) {
        ctx.log.warn(`dashboard: a setup request was refused (${gate.route}; ${gate.reason})`);
        return send(409, { error: SETUP_REFUSED });
      }
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname.startsWith('/api/')) {
        if (req.headers['x-alex-bot'] !== '1') return send(403, { error: 'Forbidden' });
        const body = req.method === 'POST' ? await readJson(req) : {};
        const result = await route(ctx, req.method, url.pathname, body);
        if (Buffer.isBuffer(result?.download?.data)) {
          res.writeHead(200, { 'Content-Type': result.download.type, 'Content-Disposition': `attachment; filename="${result.download.name}"`, ...SECURITY_HEADERS });
          return res.end(result.download.data);
        }
        return send(200, result ?? { ok: true });
      }
      const file = STATIC[url.pathname];
      if (!file || req.method !== 'GET') return send(404, 'Not found', 'text/plain');
      return send(200, fs.readFileSync(path.join(UI_DIR, file[0])), file[1]);
    } catch (e) {
      if (!(e instanceof HttpError)) ctx.log.error(`dashboard: ${e.stack || e.message}`);
      return send(e.status ?? 400, { ...(e.data ?? {}), error: e.message });
    }
  });
  return server;
}
