// Reads settings from the .env file next to package.json.

import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The version from package.json, shown in the app, Telegram /status and the black window. */
export const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '';
  } catch {
    return '';
  }
})();

/** Settings you can change from Telegram with /set <name> <value>. */
// Every setting the user can change. `label` is used in Telegram and by the AI; the app shows
// `short` + `hint`, grouped by `group`.
export const SETTINGS = {
  buy: { key: 'buySol', label: 'SOL spent per copied buy', group: 'buy', short: 'SOL per copied buy', hint: 'How much the bot spends each time a trader buys.', min: 0.001, max: 100 },
  daily: { key: 'dailyLimitSol', label: 'Max SOL spent on buys per day', group: 'buy', short: 'Max SOL per day', hint: 'After this, buys stop until midnight. Sells still happen.', min: 0, max: 10000 },
  maxpos: { key: 'maxOpenPositions', label: 'Max open positions at once', group: 'buy', short: 'Max coins held at once', hint: 'New buys are skipped while this many are open.', min: 1, max: 100, int: true },
  minbuy: { key: 'minTraderBuySol', label: 'Ignore trader buys smaller than (SOL)', group: 'buy', short: 'Ignore trader buys under (SOL)', hint: 'Tiny buys are often tests or dust.', min: 0, max: 10000 },
  reserve: { key: 'solReserve', label: 'SOL always kept for fees', group: 'buy', short: 'SOL kept for fees', hint: 'Live mode never spends below this.', min: 0.005, max: 100 },
  slippage: { key: 'slippageBps', label: 'Slippage in bps (0 = Jupiter picks automatically)', group: 'buy', short: 'Slippage (bps)', hint: '0 = Jupiter picks automatically (recommended).', min: 0, max: 5000, int: true },
  chase: { key: 'maxChasePct', label: "Skip a copy if the price is already up more than this % since the trader bought (0 = off)", group: 'protect', short: 'No chasing: max % above their price', hint: 'Skip the copy if the price already ran up more than this since the trader bought. 0 = off.', min: 0, max: 1000 },
  safety: { key: 'safetyChecks', label: 'Scam filter: skip coins that can be frozen, printed or not sold back (1 = on, 0 = off)', group: 'protect', short: 'Scam filter', hint: 'Skip coins that can be frozen, printed, or not sold back.', min: 0, max: 1, int: true, toggle: true },
  maxloss: { key: 'dailyLossLimitSol', label: "Daily loss limit in SOL: stop new buys for the rest of the day once today's closed losses reach this (0 = off)", group: 'protect', short: 'Daily loss limit (SOL)', hint: "Once today's closed losses reach this, no new buys until tomorrow. Sells still happen. 0 = off.", min: 0, max: 10000 },
  sl: { key: 'stopLossPct', label: 'Stop-loss % (0 = off)', group: 'sell', short: 'Stop-loss %', hint: 'Sell if a coin is down this much. 0 = off.', min: 0, max: 99 },
  tp: { key: 'takeProfitPct', label: 'Take-profit % (0 = off)', group: 'sell', short: 'Take-profit %', hint: 'Sell if a coin is up this much. 0 = off.', min: 0, max: 100000 },
  smartsize: { key: 'smartSize', label: 'Smart buy size from scorecards (1 = on, 0 = off)', group: 'buy', short: 'Smart buy size', hint: 'After 5+ closed trades: 1.5× on wallets that win 60%+ and are up, 0.5× on wallets under 40% or down. Off = same size for everyone.', min: 0, max: 1, int: true, toggle: true },
  maxcoin: { key: 'maxCoinSol', label: 'Max SOL put into any one coin (0 = off)', group: 'protect', short: 'Max SOL in one coin', hint: 'No buy is bigger than this, whatever the other settings say. 0 = off.', min: 0, max: 10000 },
  autopause: { key: 'autoPauseLosses', label: 'Stop copying a wallet after this many losses in a row (0 = off)', group: 'protect', short: 'Pause a wallet after N losses in a row', hint: "Stops copying buys from a wallet that keeps losing (its sells are still copied). You can turn it back on in Wallets. 0 = off.", min: 0, max: 50, int: true },
  ladder: { key: 'ladderPct', label: 'Take-profit ladder: sell half once a coin is up this % (0 = off)', group: 'sell', short: 'Sell half at +%', hint: 'Locks in a win: sells half once a coin is up this much, and lets the rest ride (with the trailing stop if it is on). 0 = off.', min: 0, max: 100000 },
  trail: { key: 'trailingStopPct', label: 'Trailing stop %: once a coin is up 20%+, sell if it falls this much from its peak (0 = off)', group: 'sell', short: 'Trailing stop %', hint: 'Once a coin is up 20%+, sell if it drops this much from its best price. 0 = off.', min: 0, max: 95 },
};

/** Checks a /set value. Returns { key, value, def } or { error }. */
export function parseSetting(name, raw) {
  const def = SETTINGS[String(name).toLowerCase()];
  if (!def) return { error: `Unknown setting "${name}"` };
  const value = Number(raw);
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(value)) return { error: `${def.label}: please enter a number`, def };
  if (value < def.min || value > def.max) return { error: `${def.label} must be between ${def.min} and ${def.max}`, def };
  if (def.int && !Number.isInteger(value)) return { error: `${def.label} must be a whole number`, def };
  return { key: def.key, value, def };
}

/**
 * Reads settings from the .env file. Real environment variables (if set and not empty)
 * win over the file, like most tools do.
 */
export function loadConfig({ env = process.env, envFile = path.join(ROOT, '.env'), root = ROOT } = {}) {
  const vars = {};
  if (envFile && fs.existsSync(envFile)) Object.assign(vars, util.parseEnv(fs.readFileSync(envFile, 'utf8')));
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') vars[k] = v;

  // Trailing "# comments" are removed in case an older Node version left them in.
  const str = (name, def = '') => String(vars[name] ?? def).replace(/\s+#.*$/, '').trim();
  const bool = (name) => /^(1|true|yes|on)$/i.test(str(name));
  const num = (name, def) => {
    const v = str(name);
    if (v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} in .env must be a number (it is "${v}")`);
    return n;
  };

  const heliusKey = str('HELIUS_API_KEY');
  return {
    telegramToken: str('TELEGRAM_BOT_TOKEN'),
    telegramOwnerId: str('TELEGRAM_OWNER_ID'),
    telegramApiBase: str('TELEGRAM_API_BASE') || 'https://api.telegram.org',
    rpcUrl: str('RPC_URL') || (heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : ''),
    wsUrl: str('WS_URL') || (heliusKey ? `wss://mainnet.helius-rpc.com/?api-key=${heliusKey}` : ''),
    useTransactionSubscribe: bool('USE_TRANSACTION_SUBSCRIBE'),
    summaryHour: num('DAILY_SUMMARY_HOUR', 21),
    jupiterApiKey: str('JUPITER_API_KEY'),
    jupiterBaseUrl: str('JUPITER_BASE_URL') || 'https://api.jup.ag/swap/v2',
    walletFile: path.resolve(root, str('WALLET_FILE') || 'bot-wallet.json'),
    dataDir: path.resolve(root, str('DATA_DIR') || 'data'),
    timezone: str('TIMEZONE') || 'Asia/Tbilisi',
    ai: {
      provider: (str('AI_PROVIDER') || 'claude').toLowerCase(),
      apiKey: str('AI_API_KEY'),
      model: str('AI_MODEL'),
      baseUrl: str('AI_BASE_URL'),
    },
    // Step 1: hard limits (SOL). Only from .env; empty means the practice defaults in src/policy.js.
    hardLimits: {
      maxBuySol: num('HARD_MAX_BUY', undefined),
      maxCoinSol: num('HARD_MAX_COIN', undefined),
      maxDailySol: num('HARD_MAX_DAILY', undefined),
    },
    defaults: {
      buySol: num('BUY_SOL', 0.1),
      dailyLimitSol: num('DAILY_LIMIT_SOL', 1),
      maxOpenPositions: num('MAX_OPEN_POSITIONS', 5),
      minTraderBuySol: num('MIN_TRADER_BUY_SOL', 0.05),
      solReserve: num('SOL_RESERVE', 0.03),
      stopLossPct: num('STOP_LOSS_PCT', 0),
      takeProfitPct: num('TAKE_PROFIT_PCT', 0),
      slippageBps: num('SLIPPAGE_BPS', 0),
      maxChasePct: num('MAX_CHASE_PCT', 15),
      trailingStopPct: num('TRAILING_STOP_PCT', 0),
      safetyChecks: num('SAFETY_CHECKS', 1),
      dailyLossLimitSol: num('DAILY_LOSS_LIMIT_SOL', 0),
      smartSize: num('SMART_SIZE', 0),
      maxCoinSol: num('MAX_COIN_SOL', 0),
      autoPauseLosses: num('AUTO_PAUSE_LOSSES', 0),
      ladderPct: num('LADDER_PCT', 0),
    },
  };
}

/** Returns a list of plain-English problems, empty if the config is usable. */
export function validateConfig(c) {
  const problems = [];
  if (!c.telegramToken) problems.push('TELEGRAM_BOT_TOKEN is empty. Create a bot with @BotFather in Telegram and paste its token.');
  if (!c.rpcUrl || !c.wsUrl) problems.push('HELIUS_API_KEY is empty. Get a free key at https://dashboard.helius.dev and paste it.');
  if (c.telegramOwnerId && !/^\d+$/.test(c.telegramOwnerId)) problems.push('TELEGRAM_OWNER_ID must be your numeric Telegram ID (the bot tells you yours if you leave it empty).');
  return problems;
}
