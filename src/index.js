// Starts the bot: Telegram control, the live wallet feed and the copy-trading engine.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, validateConfig } from './config.js';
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

export async function startBot(config, { log = makeLogger() } = {}) {
  const store = new Store(path.join(config.dataDir, 'state.json'), { log });
  // R1.2: every start is in practice mode, whatever was saved, before anything can trade. Positions
  // are not touched: live positions keep being managed with their own mode.
  const { previousMode, unrecognizedMode } = forcePracticeMode(store.data);
  if (previousMode === 'live') log.warn('Started in practice mode (it was live before the restart). New live buys need a fresh confirmation.');
  if (unrecognizedMode) log.warn(`The saved mode was not readable (${unrecognizedMode}); started in practice mode`);
  const { keypair, created } = loadOrCreateKeypair(config.walletFile);
  if (created) log.info(`Created a new bot wallet: ${keypair.address} (saved in ${config.walletFile})`);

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
  });
  const stream = new WalletStream({ url: config.wsUrl, mode: config.useTransactionSubscribe ? 'transaction' : 'logs', log });

  let watch = trader.watchMap();
  trader.on('watch', (map) => {
    watch = map;
    stream.setAddresses([...map.keys()]);
  });
  stream.on('logs', ({ signature, address, receivedAt }) => {
    trader.onSignature(signature, watch.get(address), receivedAt).catch((e) => log.error(`trade handling: ${e.stack || e.message}`));
  });
  stream.on('transaction', ({ signature, tx, receivedAt }) => {
    trader.onTransaction(tx, signature, receivedAt).catch((e) => log.error(`trade handling: ${e.stack || e.message}`));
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

  const bot = { store, trader, stream, tg, keypair, ai: null, startedAt: Date.now() };
  const commands = new Commands({ trader, tg, keypair, rpc, stream, log, getAi: () => bot.ai, getBot: () => bot });
  bot.commands = commands;
  const toolbox = createToolbox({ trader, keypair, stream, commands, dataDir: config.dataDir, getBot: () => bot });
  bot.toolbox = toolbox;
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
  const warnings = [...store.loadWarnings];
  const dropped = takeDroppedWarning(tgData, noticeOpts);
  if (dropped) warnings.push(dropped);
  const facts = startupFacts({ data: store.data, previousMode, unrecognizedMode, settings: trader.settings(), createdWallet: created ? keypair.address : null, warnings });
  const startup = queueStartupNotice(tgData, facts, noticeOpts);
  try {
    store.saveNow();
  } catch (e) {
    // Fail safe: memory says practice, so nothing can buy live. The notice says the switch is NOT
    // saved (the next start switches again). It is still delivered from memory.
    log.error(`Could not save the switch to practice mode and the startup notice: ${e.message}. Running in practice anyway.`);
    addStartupWarning(tgData, facts, "I couldn't save to disk at startup, so the switch to practice is NOT saved yet (I'm running in practice anyway; the next start switches again). Check that the disk isn't full.", noticeOpts);
    startup.queued = true;
    startup.quiet = false;
  }
  if (!config.telegramOwnerId) log.warn('TELEGRAM_OWNER_ID is not set: the startup notice waits in the outbox until it is.');

  stream.setAddresses([...watch.keys()]);
  stream.start();
  trader.start();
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
    watchdog.stop();
    stream.stop();
    trader.stop();
    tg.stop();
    store.saveNow();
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
  const bot = await startBot(config, { log });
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
