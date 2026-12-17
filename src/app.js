// Alex Bot as an app: starts the dashboard (with the setup screen on first run),
// then the bot itself, and opens your browser. "Start Alex Bot.bat" runs this.
//
//   node src/app.js               normal start (opens the dashboard in your browser)
//   node src/app.js --no-browser  start without opening a window (servers)

import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ROOT, VERSION, loadConfig, validateConfig } from './config.js';
import { startBot, makeLogger } from './index.js';
import { RugCheck } from './rugcheck.js';
import { SetupWizard } from './setup.js';
import { updateEnvFile } from './envfile.js';
import { createDashboardServer } from './dashboard.js';
import { openInBrowser, openAppWindow } from './open.js';
import { beginRecovery, restoreCandidate, listCandidates } from './recovery.js';
import { acquireFolderLock } from './instance-lock.js';

export const DEFAULT_PORT = 3777;

export async function createApp({
  rootDir = ROOT,
  port = DEFAULT_PORT,
  env = process.env,
  log = makeLogger(),
  rpcUrlForKey,
  onQuit,
} = {}) {
  const envFile = path.join(rootDir, '.env');
  const templateFile = path.join(rootDir, '.env.example');
  const readConfig = () => loadConfig({ env, envFile, root: rootDir });
  let config = readConfig();
  const configured = (c) => validateConfig(c).length === 0 && !!c.telegramOwnerId;

  const ctx = {
    bot: null,
    starting: false,
    startError: null,
    rootDir,
    envFile,
    templateFile,
    aiBaseUrl: config.ai.baseUrl,
    log,
    isWindows: process.platform === 'win32',
  };

  ctx.setup = new SetupWizard({
    telegramApiBase: config.telegramApiBase,
    jupiterBaseUrl: config.jupiterBaseUrl,
    rpcUrlForKey,
    log,
    initial: {
      telegramToken: config.telegramToken,
      ownerId: config.telegramOwnerId,
      heliusKey: (env.HELIUS_API_KEY ?? '') || readEnvValue(envFile, 'HELIUS_API_KEY'),
      jupiterKey: (env.JUPITER_API_KEY ?? '') || readEnvValue(envFile, 'JUPITER_API_KEY'),
    },
  });

  const launch = async () => {
    ctx.starting = true;
    ctx.startError = null;
    try {
      ctx.bot = await startBot(config, { log, rugcheck: new RugCheck({ log }) });
    } catch (e) {
      ctx.startError = e.message;
      if (e.safeStop) {
        // R1.3 safe stop: the dashboard stays up and shows why; nothing is traded.
        ctx.safeStop = { ...e.safeStop, text: e.text };
        log.error(e.message);
        // R3: an unusable or missing state.json: copy the damaged file (byte-verified), then offer the
        // backups on the dashboard. Other safe stops (two writers, a failed copy) are not recovered here.
        if (['unreadable', 'missing', 'malformed-structure'].includes(e.safeStop.reason)) {
          ctx.recovery = await withFolderLock(() => beginRecovery(config.dataDir)).catch((err) => ({ readOnly: true, reason: err.message, current: null, unknownCurrent: true }));
          if (ctx.recovery.readOnly) log.error(`Recovery is read-only: ${ctx.recovery.reason}`);
          else if (ctx.recovery.preserved) log.info(`The damaged state.json was copied to data/${ctx.recovery.preserved} (verified)`);
        }
        return;
      }
      if (e.lockRefused) {
        // R2: another copy holds this folder or this wallet: the dashboard shows why; nothing changed.
        ctx.lockRefused = { ...e.lockRefused, text: e.message };
        log.error(e.message);
        return;
      }
      log.error(`Could not start the bot: ${e.stack || e.message}`);
      throw e;
    } finally {
      ctx.starting = false;
    }
  };

  // R2/R3: recovery writes (the preserved copy, a restore) only while holding the folder, like a start.
  const withFolderLock = async (fn) => {
    const lock = await acquireFolderLock(config.dataDir, { version: 'recovery', log });
    try {
      return fn();
    } finally {
      await lock.release();
    }
  };

  // R3: restore a chosen candidate, then start again (all trading stays stopped until the review).
  ctx.restore = async ({ file, sha256 }) => {
    if (!ctx.safeStop || !ctx.recovery) throw new Error('Nothing to recover.');
    const marker = await withFolderLock(() => restoreCandidate(config.dataDir, { rel: file, sha256, recovery: ctx.recovery }));
    log.warn(`Restored state.json from ${marker.restoredFrom}; trading stays stopped until the review is finished`);
    ctx.safeStop = null;
    ctx.recovery = null;
    await launch();
    return marker;
  };
  ctx.recoveryCandidates = () => listCandidates(config.dataDir);
  ctx.dataDir = () => config.dataDir;

  // S: setup only in first-run mode (the app started without a complete .env, the bot isn't
  // running or starting, and there is no safe stop or lock refusal). An allow-list: any other
  // state, a future one included, refuses.
  ctx.firstRun = !configured(config);
  ctx.setupAllowed = () => {
    if (ctx.safeStop) return { ok: false, reason: 'safe-stop' };
    if (ctx.lockRefused) return { ok: false, reason: 'lock-refused' };
    if (ctx.starting || ctx.finishing) return { ok: false, reason: 'starting' };
    if (ctx.bot) return { ok: false, reason: 'running' };
    if (ctx.firstRun !== true) return { ok: false, reason: 'configured' };
    return { ok: true };
  };

  ctx.finishSetup = async () => {
    const allowed = ctx.setupAllowed();
    if (!allowed.ok) throw Object.assign(new Error("Setup isn't available now: Alex Bot is already set up or stopped safely. Nothing was written."), { status: 409, reason: allowed.reason });
    if (!ctx.setup.ready()) throw Object.assign(new Error('Finish all the steps first.'), { status: 400 });
    // Closed at once (synchronously): a second finish or any setup call meanwhile is refused.
    ctx.finishing = true;
    try {
      updateEnvFile(envFile, templateFile, ctx.setup.envValues());
      await ctx.setup.stop();
      config = readConfig();
      if (!configured(config)) throw new Error(validateConfig(config).join(' ') || 'Setup is not complete.');
    } catch (e) {
      ctx.finishing = false; // not started: setup can be corrected (no lock-out)
      throw e;
    }
    // From here on this process is set up: setup stays closed, whatever the start brings.
    ctx.firstRun = false;
    ctx.setup.lock('configured');
    ctx.finishing = false;
    await launch();
  };

  const server = createDashboardServer(ctx);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const url = `http://localhost:${server.address().port}/`;

  if (configured(config)) {
    ctx.setup.lock('configured'); // S: set up already: the helper never contacts anything
    await launch();
  } else await ctx.setup.resume();

  const stop = async () => {
    server.closeAllConnections?.();
    server.close();
    await ctx.setup.stop();
    await ctx.bot?.stop();
  };
  ctx.quit = async () => {
    log.info('Quit from the app');
    await stop();
    if (onQuit) onQuit();
    else process.exit(0);
  };
  return { url, ctx, server, stop };
}

function readEnvValue(file, key) {
  try {
    const m = fs.readFileSync(file, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].replace(/\s+#.*$/, '').trim() : '';
  } catch {
    return '';
  }
}

async function main() {
  const logFile = process.argv.includes('--log') ? path.join(ROOT, 'data', 'alex-bot.log') : null;
  const log = makeLogger({ file: logFile });
  if (logFile) {
    process.on('uncaughtException', (e) => {
      log.error(`Crashed: ${e.stack || e}`);
      process.exit(1);
    });
  }
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) {
    console.log(`\n  Alex Bot needs Node.js 22 or newer (you have ${process.versions.node}).\n  Install the LTS version from https://nodejs.org and start again.\n`);
    openInBrowser('https://nodejs.org/en/download');
    process.exit(1);
  }
  const noBrowser = process.argv.includes('--no-browser') || (process.platform === 'linux' && !process.env.DISPLAY);
  const port = Number(process.env.ALEX_PORT) || DEFAULT_PORT;
  process.on('unhandledRejection', (e) => log.error(`Unhandled: ${e?.stack || e}`));

  let app;
  try {
    app = await createApp({ port, log });
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      log.info(`Alex Bot is already running. Opening its dashboard: http://localhost:${port}/`);
      if (!noBrowser) openAppWindow(`http://localhost:${port}/`);
      setTimeout(() => process.exit(0), 1500);
      return;
    }
    log.error(e.stack || e.message);
    process.exit(1);
  }

  const line = '─'.repeat(58);
  log.info(`Alex Bot ${VERSION} started from ${ROOT}, dashboard ${app.url}`);
  console.log(`\n  ${line}\n   ALEX BOT ${VERSION} IS RUNNING\n\n   Dashboard:  ${app.url}\n   Phone:      your Telegram bot (tap the buttons)\n\n   This black window is the bot's engine.\n   Keep it open (minimize it). Closing it stops the bot.\n  ${line}\n`);
  if (!app.ctx.bot) {
    console.log(noBrowser
      ? `  Setup needed: open ${app.url} in a browser on this computer.\n  (On a server, copy your .env and bot-wallet.json from your PC instead.)\n`
      : '  First time? The setup screen is open in your browser.\n');
  }
  if (!noBrowser) openAppWindow(app.url);

  const shutdown = async (sig) => {
    log.info(`${sig}: saving and stopping…`);
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP')); // window closed on Windows
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
