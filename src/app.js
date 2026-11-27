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
import { SetupWizard } from './setup.js';
import { updateEnvFile } from './envfile.js';
import { createDashboardServer } from './dashboard.js';
import { openInBrowser, openAppWindow } from './open.js';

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
      ctx.bot = await startBot(config, { log });
    } catch (e) {
      ctx.startError = e.message;
      if (e.safeStop) {
        // R1.3 safe stop: the dashboard stays up and shows why; nothing is traded or written.
        ctx.safeStop = { ...e.safeStop, text: e.text };
        log.error(e.message);
        return;
      }
      log.error(`Could not start the bot: ${e.stack || e.message}`);
      throw e;
    } finally {
      ctx.starting = false;
    }
  };

  ctx.finishSetup = async () => {
    updateEnvFile(envFile, templateFile, ctx.setup.envValues());
    await ctx.setup.stop();
    config = readConfig();
    if (!configured(config)) throw new Error(validateConfig(config).join(' ') || 'Setup is not complete.');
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

  if (configured(config)) await launch();
  else await ctx.setup.resume();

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
