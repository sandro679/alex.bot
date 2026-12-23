// Starts the bot: Telegram control, the live wallet feed and the copy-trading engine.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, validateConfig, VERSION } from './config.js';
import { Store } from './store.js';
import { loadOrCreateKeypair } from './wallet.js';
import { Rpc } from './rpc.js';
import { Jupiter } from './jupiter.js';
import { Telegram, CommandLog } from './telegram.js';
import { WalletStream } from './stream.js';
import { Watchdog } from './watchdog.js';
import { CopyTrader } from './trader.js';
import { Commands, MAIN_KEYBOARD, riskOf } from './commands.js';
import { esc } from './format.js';
import { AiAgent } from './ai.js';
import { createToolbox } from './assistant-tools.js';
import { forcePracticeMode, startupFacts, queueStartupNotice, addStartupWarning, takeDroppedWarning, takeQuietSummary, STARTUP_QUIET_MS } from './startup.js';
import { classifyIdentity, readMarkerFile, appendMarkers, IdentityDiagnostics, holdText, findMalformedLive, quarantineMalformed, embeddedMatches } from './wallet-identity.js';
import { preserveOriginal } from './preserve.js';
import { acquireFolderLock, acquireWalletLock } from './instance-lock.js';
import { pendingReview } from './recovery.js';
import { TraderIntel } from './ti/service.js';
import { weeklyText, alertsText } from './ui/ti-view.js';
import { SOL_MINT } from './parse.js';
import { RugCheck } from './rugcheck.js';
import { keepWarm } from './net.js';

/** R1.3: the bot stopped without changing anything (see Store.enterSafeStop). */
export class SafeStopError extends Error {
  constructor(text, safeStop) {
    super(text.replace(/<[^>]+>/g, ''));
    this.text = text;
    this.safeStop = safeStop;
  }
}

function safeStopText(s) {
  const head = '⛔ <b>Alex Bot stopped safely.</b> Nothing is traded (practice or live).';
  if (s.reason === 'state-changed') return `${head}\n<code>state.json</code> was changed by another program while Alex Bot was starting (two copies running?). Nothing was overwritten. Close the other copy, then start again.`;
  if (s.reason === 'preserve-failed') return `${head}\nSome saved live positions are damaged, and I couldn't keep an exact copy of the saved state (${esc(s.detail)}), so I changed nothing. Check that the disk isn't full or read-only, then start again.`;
  if (s.reason === 'missing') return `${head}\n<code>state.json</code> is missing, but files that may hold your positions exist. Nothing was changed or deleted. Open the dashboard to choose a backup to restore (or copy one to data/state.json by hand).`;
  return `${head}\nSaved state can't be read (${esc(s.detail)}). Nothing was deleted. Open the dashboard to choose a backup to restore (or restore one by hand).`;
}

/** Tells the owner (best effort, sent directly: nothing may be written), then stops. */
async function safeStop(config, store, log) {
  const text = safeStopText(store.safeStop);
  if (config.telegramToken && config.telegramOwnerId) {
    const tg = new Telegram({ token: config.telegramToken, ownerId: config.telegramOwnerId, apiBase: config.telegramApiBase, log });
    await Promise.race([tg.send(text).catch((e) => log.warn(`Could not send the safe-stop message: ${e.message}`)), new Promise((r) => setTimeout(r, 5000).unref?.())]);
  }
  throw new SafeStopError(text, store.safeStop);
}

/** Logs to the console, and also to a file when the app runs in the background. */
export function makeLogger({ file = null } = {}) {
  const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 2_000_000) fs.renameSync(file, `${file}.old`);
    } catch {}
  }
  const write = (level, args) => {
    const line = [ts(), level, ...args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a)))].filter(Boolean).join(' ');
    if (file) {
      try {
        fs.appendFileSync(file, `${line}\n`);
      } catch {}
    }
    (level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log)(line);
  };
  return {
    info: (...a) => write('', a),
    warn: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
  };
}

/**
 * `rugcheck` (v4.9.0) is given only by the real app (src/app.js, main() below): the outside RugCheck
 * service. Tests start the bot without it, so they never reach the internet.
 */
export async function startBot(config, { log = makeLogger(), rugcheck = null } = {}) {
  // R2: one copy per data folder (OS-held slot + data/alex-bot.lock), taken before anything is read
  // or written. A refusal (LockRefusedError) changes nothing.
  const locks = { folder: await acquireFolderLock(config.dataDir, { version: VERSION, log }), wallet: null };
  try {
    return await startLocked(config, { log, locks, rugcheck });
  } catch (e) {
    // Not started (or safe stop, which writes nothing): the folder and the wallet are free again.
    await locks.wallet?.release().catch(() => {});
    await locks.folder.release().catch(() => {});
    throw e;
  }
}

async function startLocked(config, { log, locks, rugcheck = null }) {
  const store = new Store(path.join(config.dataDir, 'state.json'), { log });
  // R3: a restored state waits for your review: all trading stays stopped (store.tradingStop).
  const review = store.safeStop ? null : pendingReview(config.dataDir);
  if (review) store.recoveryReview = review;
  // R1.3 (S1, S2, S4): saved state that can't be trusted: stop, changing nothing.
  if (store.safeStop) return safeStop(config, store, log);
  // R1.3 (S5): damaged live entries. First an exact, verified copy of the original file (W1), then
  // the entries are set aside in state.quarantine with the original embedded. Any failure: safe stop.
  let quarantined = null;
  const malformed = findMalformedLive(store.data);
  if (malformed.length) {
    const pres = preserveOriginal({ dataDir: config.dataDir, bytes: store.originalBytes });
    if (!pres.ok) {
      store.enterSafeStop('preserve-failed', `${pres.step}: ${pres.error}`);
      return safeStop(config, store, log);
    }
    if (pres.dirSync === 'unavailable') log.warn('Folder sync is unavailable on Windows: the preserved copy\'s contents are on the disk; the exact original is also kept inside state.json');
    const q = quarantineMalformed(store.data, malformed, { preserved: pres, original: store.originalBytes, now: Date.now() });
    if (!q.ok) {
      store.enterSafeStop('preserve-failed', q.error);
      return safeStop(config, store, log);
    }
    quarantined = q.batch;
    log.warn(`${malformed.length} damaged live position entr${malformed.length === 1 ? 'y was' : 'ies were'} set aside; the exact original is kept in data/${pres.file}`);
  }
  // R1.2: every start is in practice mode, whatever was saved, before anything can trade. Positions
  // are not touched: live positions keep being managed with their own mode.
  const { previousMode, unrecognizedMode } = forcePracticeMode(store.data);
  if (previousMode === 'live') log.warn('Started in practice mode (it was live before the restart). New live buys need a fresh confirmation.');
  if (unrecognizedMode) log.warn(`The saved mode was not readable (${unrecognizedMode}); started in practice mode`);
  const { keypair, created } = loadOrCreateKeypair(config.walletFile);
  if (created) log.info(`Created a new bot wallet: ${keypair.address} (saved in ${config.walletFile})`);
  // R2: one copy per bot wallet on this computer (even from another folder), before anything is saved.
  locks.wallet = await acquireWalletLock(keypair.address);

  // R1.3: the wallet-identity check, before anything can trade. A hold is status and marking only (the
  // safety lock already refuses all live trading). Every live position present during a hold gets a
  // permanent marker, kept in the state and in the append-only data/sale-locks.jsonl (an old backup
  // can't remove one). The hold is saved in the same forced save as the switch to practice (below).
  const markerFile = path.join(config.dataDir, 'sale-locks.jsonl');
  const fileMarkers = readMarkerFile(markerFile);
  const identity = classifyIdentity({ data: store.data, address: keypair.address, created, now: Date.now(), fileMarkers });
  const identityWarnings = [];
  if (!fileMarkers.ok) {
    log.error(`data/sale-locks.jsonl could not be read (${fileMarkers.error}); it was not changed, and every live position is treated as affected`);
    identityWarnings.push("The sale-lock record file (data/sale-locks.jsonl) could not be read. It was not changed; every live position is treated as affected.");
  } else {
    // The file gets every marker it doesn't have yet (append only, never rewritten).
    const inFile = new Set(fileMarkers.entries.map((m) => `${m.mint}|${m.openedAt ?? ''}|${m.buyTx ?? ''}`));
    const missing = (store.data.walletRecovery?.markers ?? []).filter((m) => !inFile.has(`${m.mint}|${m.openedAt ?? ''}|${m.buyTx ?? ''}`));
    try {
      appendMarkers(markerFile, missing);
    } catch (e) {
      log.error(`Could not add to data/sale-locks.jsonl: ${e.message}`);
      identityWarnings.push("I couldn't add to the sale-lock record file (data/sale-locks.jsonl); the markers are kept in the saved state.");
    }
  }
  if (identity.hold) log.warn(`Wallet check: ${holdText(identity.hold.kind)} (live positions are kept exactly as saved; the safety lock refuses all live trading)`);
  if (identity.lifted) log.info('Wallet check: the earlier hold no longer applies (markers stay; the safety lock still refuses all live trading)');

  const rpc = new Rpc(config.rpcUrl, { log });
  const jupiter = new Jupiter({ apiKey: config.jupiterApiKey, baseUrl: config.jupiterBaseUrl });
  const tg = new Telegram({ token: config.telegramToken, ownerId: config.telegramOwnerId, apiBase: config.telegramApiBase, log });
  const trader = new CopyTrader({
    store,
    rpc,
    jupiter,
    keypair,
    notify: (text, extra) => tg.send(text, extra),
    log,
    defaults: config.defaults,
    timezone: config.timezone,
    summaryHour: config.summaryHour,
    hardLimits: config.hardLimits, // Step 1: from .env only
    rugcheck, // v4.9.0: null in tests
  });
  const stream = new WalletStream({ url: config.wsUrl, mode: config.useTransactionSubscribe ? 'transaction' : 'logs', log });

  let watch = trader.watchMap();
  trader.on('watch', (map) => {
    watch = map;
    stream.setAddresses([...map.keys()]);
  });
  stream.on('logs', ({ signature, address, receivedAt, hint }) => {
    trader.onSignature(signature, watch.get(address), receivedAt, hint).catch((e) => log.error(`trade handling: ${e.stack || e.message}`));
  });
  stream.on('transaction', ({ signature, tx, receivedAt }) => {
    trader.onTransaction(tx, signature, receivedAt).catch((e) => log.error(`trade handling: ${e.stack || e.message}`));
  });
  // v4.12.0 live stop-loss: every trade of an open pump.fun coin, from its launch curve.
  trader.on('price-watch', (list) => stream.setAccounts(list));
  stream.on('account', ({ address, data }) => {
    trader.onCurve(address, data).catch((e) => log.error(`live stop-loss: ${e.message}`));
  });
  let warnedSubscribe = false;
  stream.on('subscribeError', ({ kind, error }) => {
    if (warnedSubscribe) return;
    warnedSubscribe = true;
    const hint =
      kind === 'tx'
        ? 'Your Helius plan probably does not include transactionSubscribe. Set USE_TRANSACTION_SUBSCRIBE=false in .env and restart.'
        : 'Check your HELIUS_API_KEY.';
    tg.send(`⚠️ The live feed could not subscribe: ${esc(error?.message)}\n${hint}`);
  });

  const bot = { store, trader, stream, tg, keypair, rpc, ai: null, startedAt: Date.now(), rugcheck };
  // R2: saving problems are reported, never a crash. While saving fails, no new buys (sells and exits
  // continue); when it works again, buys resume. If another program changes state.json, nothing is
  // overwritten and all trading stops until a restart.
  store.onSaveFailure = (f) => {
    tg.send(`⚠️ <b>I can't save to disk</b> (${esc(f.error)}).\nUntil saving works again I'm <b>not copying new buys</b>; sells and exits continue. I keep trying by myself. Check that the disk isn't full.`).catch(() => {});
  };
  store.onSaveRecovered = (f) => {
    tg.send(`✅ Saving to disk works again (after ${f.count} failed attempt${f.count === 1 ? '' : 's'}). Copying buys again.`).catch(() => {});
  };
  store.onWriterConflict = (c) => {
    tg.send(`⛔ <b>${esc(c.detail)}</b> while I was running (another copy of Alex Bot, or another program?).\nI did <b>not</b> overwrite it, and I've <b>stopped all trading</b>: no buys and no sells. Close the other program or copy, then restart Alex Bot.`).catch(() => {});
  };
  const commands = new Commands({ trader, tg, keypair, rpc, stream, log, getAi: () => bot.ai, getBot: () => bot });
  bot.commands = commands;
  const toolbox = createToolbox({ trader, keypair, stream, commands, dataDir: config.dataDir, getBot: () => bot });
  bot.toolbox = toolbox;
  // Trader Intelligence (information only, practice data only): it gets read-only views of the bot and
  // writes only under data/ti/. Rankings never change buy sizes, copied wallets, pauses or the mode.
  const ti = new TraderIntel({
    dir: path.join(config.dataDir, 'ti'),
    tz: trader.timezone,
    log,
    getTraders: () => Object.entries(trader.state.wallets).map(([wallet, w]) => ({ wallet, name: w.name, addedAt: w.addedAt })),
    getBotPositions: (wallet) =>
      trader
        .positionsList('practice')
        .filter((p) => p.source === wallet)
        .map((p) => ({ mint: p.mint, costSol: p.costSol, valueSol: p.lastValueSol != null && trader.now() - (p.lastValueAt ?? 0) < 10 * 60_000 ? p.lastValueSol : null })),
    quote: async (mint, amount) => Number(await jupiter.quoteOut(mint, SOL_MINT, amount)) / 1e9,
    isWatching: () => !!stream.isOpen?.(),
    notify: (snap) => tg.queueNotice({ text: weeklyText(snap) }), // the weekly summary: text only, no buttons
    notifyAlerts: (a) => tg.queueNotice({ text: alertsText(a) }), // new alerts: text only, no buttons
  });
  trader.on('traderSwap', (e) => ti.recordSwap(e));
  trader.on('trade', (e) => ti.recordBot(e));
  bot.ti = ti;
  /** Turns the chat brain on (or off with no key). Returns the agent. */
  bot.setAi = ({ provider, apiKey, model, baseUrl } = {}) => {
    bot.ai = apiKey ? new AiAgent({ provider, apiKey, model, baseUrl, toolbox, log, historyFile: path.join(config.dataDir, 'ai-history.json') }) : null;
    return bot.ai;
  };
  if (config.ai?.apiKey) {
    try {
      bot.setAi(config.ai);
    } catch (e) {
      log.error(`Chat is off: ${e.message}`);
    }
  }
  tg.onCommand = (cmd, args) => commands.handle(cmd, args);
  tg.onCallback = (data, cq) => commands.handleCallback(data, cq);
  // Remembers handled commands across restarts, so Telegram re-delivering one never runs it twice.
  tg.cmdLog = new CommandLog(store);
  tg.riskOf = riskOf;
  tg.describeInterrupted = (o) => commands.describeInterrupted(o); // after a restart: what happened to each coin of a sale
  // Stage D: the backlog after a start is planned before anything runs (latest choice, fresh confirmations).
  tg.isRerunnable = (cmd) => commands.isRerunnable(cmd);
  tg.planBacklog = (items, opts) => commands.planBacklog(items, opts);
  tg.applySafeDefault = (group) => commands.applySafeDefault(group);
  tg.askFresh = (cmd, args) => commands.askFresh(cmd, args);
  tg.describeBacklog = (plan) => commands.describeBacklog(plan);

  // R1.2: the startup notice goes into the durable outbox, saved in the SAME disk save as the switch
  // to practice (a crash can't lose it, or the fact that the bot was live). Sent once Telegram is up.
  const noticeOpts = { now: tg.cmdLog.now(), markup: MAIN_KEYBOARD, protections: protectionsLine(trader.settings()), timezone: config.timezone };
  const tgData = tg.cmdLog.data;
  const warnings = [...store.loadWarnings, ...identityWarnings];
  // Plain text: startup warnings are escaped when the notice is built.
  if (review) warnings.push(`♻️ The saved state was restored from ${review.restoredFrom ?? 'a backup (the review record is unreadable)'}. ALL TRADING IS STOPPED until you finish the review on the dashboard: positions are not managed meanwhile (no stop-loss, no copied sells, no sales).`);
  const dropped = takeDroppedWarning(tgData, noticeOpts);
  if (dropped) warnings.push(dropped);
  const facts = startupFacts({ data: store.data, previousMode, unrecognizedMode, settings: trader.settings(), createdWallet: created ? keypair.address : null, warnings, hold: identity.hold });
  const startup = queueStartupNotice(tgData, facts, noticeOpts);
  try {
    if (quarantined) {
      // 7a–7e: only if state.json is still exactly what was read at start; then check the saved copy.
      store.saveNowChecked(store.originalBytes);
      const back = JSON.parse(fs.readFileSync(store.file, 'utf8'));
      if (!embeddedMatches(back.quarantine?.batches?.at(-1)?.original, store.originalBytes)) throw Object.assign(new Error('the saved copy of the original did not read back exactly'), { code: 'READBACK' });
    } else store.saveNow();
  } catch (e) {
    if (quarantined) {
      store.enterSafeStop(e.code === 'STATE_CHANGED' ? 'state-changed' : 'preserve-failed', e.message);
      return safeStop(config, store, log);
    }
    // Fail safe: memory says practice, so nothing can buy live. The notice says the switch is NOT
    // saved (the next start switches again). It is still delivered from memory.
    log.error(`Could not save the switch to practice mode and the startup notice: ${e.message}. Running in practice anyway.`);
    addStartupWarning(tgData, facts, "I couldn't save to disk at startup, so the switch to practice is NOT saved yet (I'm running in practice anyway; the next start switches again). Check that the disk isn't full.", noticeOpts);
    startup.queued = true;
    startup.quiet = false;
  }
  if (!config.telegramOwnerId) log.warn('TELEGRAM_OWNER_ID is not set: the startup notice waits in the outbox until it is.');

  stream.setAddresses([...watch.keys()]);
  // v4.10.0 copy speed: connections to the services a copy needs stay open. Only in the real app (it is the
  // one that brings RugCheck), and only with a real (https) RPC.
  const stopWarm = rugcheck && /^https:/i.test(config.rpcUrl) ? keepWarm([config.rpcUrl, config.jupiterBaseUrl, rugcheck.baseUrl]) : () => {};
  stream.start();
  trader.start();
  ti.start();
  const watchdog = new Watchdog({ stream, notify: (text) => tg.send(text).catch(() => {}), reconcile: () => trader.reconcile(), log });
  watchdog.start();
  bot.watchdog = watchdog;
  // Two copies of the bot (e.g. this PC and a cloud server) with the same Telegram bot would
  // buy everything twice. Telegram tells us ("409 Conflict"); stop buying until one is closed.
  tg.onConflict = () => {
    trader.blockedReason = 'another Alex Bot is running with the same Telegram bot';
    log.warn('Another Alex Bot is running with this Telegram bot: buys are stopped until only one is left');
    tg.send(`⛔ <b>Another Alex Bot is running</b> with this same Telegram bot (on another PC or a server?).\nSo nothing gets bought twice, I've <b>stopped copying buys</b> until only one is left. Close one of them (⏻ in the app).`).catch(() => {});
  };
  tg.onConflictEnd = () => {
    trader.blockedReason = null;
    log.info('Only one Alex Bot is running again: copying buys');
    tg.send('✅ Only one Alex Bot is running now. Copying buys again.').catch(() => {});
  };
  await tg.start();

  // R1.2: the startup notice (queued above) goes out through the outbox; "delivered" is recorded only
  // when Telegram confirms it. Quiet restarts get one summary when the quiet window ends.
  await tg.flushOutbox();
  if (tgData.startup?.deliveredAt == null && startup.queued) log.info('Startup notice is waiting to be delivered (it stays in the outbox until Telegram confirms it)');
  // R1.3: finalized lookups of the held live positions' buys. Diagnostic only (they name likely original
  // wallets); no result ever lifts a hold.
  const diagnostics = store.data.walletHold ? new IdentityDiagnostics({ store, rpc, address: keypair.address, log }) : null;
  diagnostics?.start();
  bot.diagnostics = diagnostics;
  let quietTimer = null;
  if (startup.quiet) {
    const until = (tgData.startup?.delivered?.at ?? Date.now()) + STARTUP_QUIET_MS - Date.now();
    quietTimer = setTimeout(() => {
      const text = takeQuietSummary(tgData, noticeOpts);
      if (text) tg.queueNotice({ text });
    }, Math.max(1000, until));
    quietTimer.unref?.();
  }

  const stop = async () => {
    if (quietTimer) clearTimeout(quietTimer);
    diagnostics?.stop();
    watchdog.stop();
    stream.stop();
    stopWarm();
    trader.stop();
    ti.stop();
    tg.stop();
    try {
      store.saveNow();
    } catch (e) {
      log.error(`Could not save while stopping: ${e.message}`);
    }
    store.close(); // L20: a stopped copy never writes again
    await locks.wallet?.release();
    await locks.folder.release();
  };
  bot.stop = stop;
  return bot;
}

/** "🛡 Protections: no chasing over +15% · scam filter on · trailing stop off · daily loss limit off" */
export function protectionsLine(s) {
  return [
    `🛡 Protections: ${s.maxChasePct > 0 ? `no chasing over +${s.maxChasePct}%` : 'chasing allowed'}`,
    `scam filter ${Number(s.safetyChecks) ? 'on' : 'OFF'}`,
    `trailing stop ${s.trailingStopPct > 0 ? `${s.trailingStopPct}%` : 'off'}`,
    `daily loss limit ${s.dailyLossLimitSol > 0 ? `${s.dailyLossLimitSol} SOL` : 'off'}`,
    `rug shield ${Number(s.rugGuard ?? 0) ? 'on' : 'OFF'}`,
  ].join(' · ');
}

async function main() {
  const log = makeLogger();
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    log.error(e.message);
    process.exit(1);
  }
  const problems = validateConfig(config);
  if (problems.length) {
    log.error('The .env file needs fixing:\n  - ' + problems.join('\n  - '));
    process.exit(1);
  }
  process.on('unhandledRejection', (e) => log.error(`Unhandled: ${e?.stack || e}`));
  let bot;
  try {
    bot = await startBot(config, { log, rugcheck: new RugCheck({ log }) });
  } catch (e) {
    if (e.lockRefused) {
      // R2: another copy holds this folder or wallet: say why and exit, changing nothing.
      log.error(e.message);
      process.exit(1);
    }
    if (!e.safeStop) throw e;
    // R1.3 safe stop: stay up doing nothing (no restart loop on a server), changing nothing.
    log.error(e.message);
    setInterval(() => {}, 1 << 30);
    return;
  }
  const shutdown = async (sig) => {
    log.info(`${sig} received, saving and stopping…`);
    await bot.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
