// Reads settings from the .env file next to package.json.

import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import { RUG_DEFAULTS } from './rug-guard.js';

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
  chase: { key: 'maxChasePct', label: "Skip a copy if the price is already up more than this % since the trader bought (0 = off)", group: 'protect', short: 'No chasing: max % above their price', hint: 'Skip the copy if the price already ran up more than this since the trader bought. 0 = off. One wallet can have its own limit: /chase NAME 50.', min: 0, max: 1000 },
  // v4.9.8 (off by default): falling price.
  dip: { key: 'maxDipPct', label: 'Falling price: skip a copy if the price is already more than this % below what the trader paid (0 = off)', group: 'protect', short: 'Falling price: max % below their price', hint: 'A price already below what the trader paid usually means it is falling. In the replays these copies lost. 0 = off.', min: 0, max: 99 },
  // v4.9.8 entry rules (src/entry-rules.js), off by default.
  onlypump: { key: 'onlyPump', label: 'Coin type: copy only pump.fun and letsbonk coins (address ends in "pump" or "bonk") (1 = on, 0 = off)', group: 'protect', short: 'Only pump.fun and letsbonk coins', hint: 'Skips coins from other launchpads, such as Bags. In the replays those coins lost money and filled the slots. Off = copy every kind of coin.', min: 0, max: 1, int: true, toggle: true },
  // v4.14.0 (on by default): pool coins.
  nopool: { key: 'noPool', label: 'Pool coins: skip a coin that already left its launch curve and trades in a pool (1 = on, 0 = off)', group: 'protect', short: 'Skip pool coins', hint: 'Copies only coins still on their pump.fun or letsbonk launch curve. The live stop-loss cannot watch coins in a pool. In the replay this changed the profit very little. Off = copy pool coins too.', min: 0, max: 1, int: true, toggle: true },
  maxmcap: { key: 'maxMcapSol', label: "Market cap: skip a coin worth this many SOL or more in total, at the price the trader paid (0 = off)", group: 'protect', short: 'Max market cap (SOL)', hint: 'All tokens of the coin times the price the trader paid. In the replays, coins worth 300 SOL or more did worse. 0 = off.', min: 0, max: 1000000 },
  maxrise5: { key: 'maxRise5Pct', label: "Price spike: skip a coin that rose this % or more in the 5 minutes before the trader's buy (0 = off)", group: 'protect', short: 'Price spike: max % up in 5 min', hint: "In the replays, most coins that had just jumped 30% fell by half soon after. Read from the coin's own pool next to the other checks (one extra Helius call per buy); if it can't be read, the coin is copied. 0 = off.", min: 0, max: 100000 },
  safety: { key: 'safetyChecks', label: 'Scam filter: skip coins that can be frozen, printed or not sold back (1 = on, 0 = off)', group: 'protect', short: 'Scam filter', hint: 'Skip coins that can be frozen, printed, or not sold back.', min: 0, max: 1, int: true, toggle: true },
  maxloss: { key: 'dailyLossLimitSol', label: "Daily loss limit in SOL: stop new buys for the rest of the day once today's closed losses reach this (0 = off)", group: 'protect', short: 'Daily loss limit (SOL)', hint: "Once today's closed losses reach this, no new buys until tomorrow. Sells still happen. 0 = off.", min: 0, max: 10000 },
  sl: { key: 'stopLossPct', label: 'Stop-loss % (0 = off)', group: 'sell', short: 'Stop-loss %', hint: 'Sell if a coin is down this much. 0 = off.', min: 0, max: 99 },
  tp: { key: 'takeProfitPct', label: 'Take-profit % (0 = off)', group: 'sell', short: 'Take-profit %', hint: 'Sell if a coin is up this much. 0 = off.', min: 0, max: 100000 },
  smartsize: { key: 'smartSize', label: 'Smart buy size from scorecards (1 = on, 0 = off)', group: 'buy', short: 'Smart buy size', hint: 'After 5+ closed trades: 1.5× on wallets that win 60%+ and are up, 0.5× on wallets under 40% or down. Off = same size for everyone.', min: 0, max: 1, int: true, toggle: true },
  maxcoin: { key: 'maxCoinSol', label: 'Max SOL put into any one coin (0 = off)', group: 'protect', short: 'Max SOL in one coin', hint: 'No buy is bigger than this, whatever the other settings say. 0 = off.', min: 0, max: 10000 },
  autopause: { key: 'autoPauseLosses', label: 'Stop copying a wallet after this many losses in a row (0 = off)', group: 'protect', short: 'Pause a wallet after N losses in a row', hint: "Stops copying buys from a wallet that keeps losing (its sells are still copied). You can turn it back on in Wallets. 0 = off.", min: 0, max: 50, int: true },
  ladder: { key: 'ladderPct', label: 'Take-profit ladder: sell half (or the laddersize %) once a coin is up this % (0 = off)', group: 'sell', short: 'Sell half at +%', hint: 'Locks in a win: sells half (or the % in "Ladder: % sold") once a coin is up this much, and lets the rest ride (with the trailing stop if it is on). 0 = off.', min: 0, max: 100000 },
  // v4.9.8: how much the ladder sells (50 = half, as before).
  laddersize: { key: 'ladderSellPct', label: 'Take-profit ladder: the % of the coin it sells (50 = half)', group: 'sell', short: 'Ladder: % sold', hint: 'How much the take-profit ladder sells once a coin is up the ladder %. 50 = half (as before), 100 = all of it.', min: 1, max: 100 },
  trail: { key: 'trailingStopPct', label: 'Trailing stop %: once a coin is up 20%+, sell if it falls this much from its peak (0 = off)', group: 'sell', short: 'Trailing stop %', hint: 'Once a coin is up 20%+, sell if it drops this much from its best price. 0 = off.', min: 0, max: 95 },
  // v4.9.8: which trader sells are copied, and a time stop. The defaults change nothing (every sell copied, no time stop).
  copysells: { key: 'copySells', label: "Copy the traders' sells (1 = on, 0 = off: only the bot's own exits sell)", group: 'sell', short: "Copy the traders' sells", hint: "Off = a trader selling never sells your coin. Only your stop-loss, take-profit, ladder, trailing stop, time stop and the rug shield sell. Set at least one of them before turning this off.", min: 0, max: 1, int: true, toggle: true },
  copysellmin: { key: 'copySellMinPct', label: "Copy a trader's sell only if it sells at least this % of their coins, or the last of them (0 = copy every sell)", group: 'sell', short: 'Copy only sells of at least % of their bag', hint: 'Small sells (a trader taking a little profit) are not copied; their last sell, which empties their bag, always is. 0 = copy every sell.', min: 0, max: 100 },
  copysellwait: { key: 'copySellWaitSec', label: "Wait before copying an early sell: a trader's sell in the first N seconds after our buy is copied only once our coin is N seconds old (0 = off)", group: 'sell', short: 'Copy an early sell only after N seconds', hint: 'A trader who sells seconds after buying often shakes copiers out. Their sell is carried out once our coin is this old, at the price then; your stop-loss, take-profit and crash exit still work meanwhile. 0 = off.', min: 0, max: 3600, int: true },
  // v4.12.0 (src/curve-price.js): between the 20-second checks, a fall past the stop-loss is seen live.
  livestop: { key: 'liveStop', label: 'Live stop-loss: watch every trade of an open pump.fun coin, so the stop-loss and the crash exit act at once, not at the next 20-second check (1 = on, 0 = off)', group: 'sell', short: 'Live stop-loss', hint: 'For coins still on their pump.fun launch curve, in practice mode. Coins in a pool, and the take-profit, keep the 20-second check. In the replay this lost less. Off = only the 20-second check.', min: 0, max: 1, int: true, toggle: true },
  timestop: { key: 'timeStopMin', label: 'Time stop: sell a coin after this many minutes if it is not up the time stop % (0 = off)', group: 'sell', short: 'Time stop: after N minutes', hint: 'Sells a coin that went nowhere: after this many minutes, if it is not up at least "Time stop: must be up %". 0 = off.', min: 0, max: 10080 },
  timestoppct: { key: 'timeStopPct', label: 'Time stop: the % a coin must be up by then, or it is sold (0 = sold unless in profit)', group: 'sell', short: 'Time stop: must be up %', hint: 'Used only when the time stop is on. 0 = sold unless it is in profit; 5 = sold unless it is up 5%; -20 = sold only if it is down more than 20%.', min: -99, max: 1000 },
  // v4.13.0: the morning report (trader.js nightText).
  morning: { key: 'morningHour', label: 'Morning report: the hour (1-23, local time) at which Telegram gets a short report of the 12 hours before it (0 = off)', group: 'report', short: 'Morning report at (hour)', hint: 'Wins, losses, total SOL and the best and worst trader of the last 12 hours. 9 = at 9:00, about 21:00 to 9:00. 0 = off.', min: 0, max: 23, int: true },
  // v4.9.0 Rug shield (src/rug-guard.js). Defaults: RUG_DEFAULTS, chosen from the replay of 149 logged trades.
  rugshield: { key: 'rugGuard', label: "Rug shield: check the trader's own buy before copying (wash trades, hidden bags) (1 = on, 0 = off)", group: 'rug', short: 'Rug shield checks', hint: "Reads the trader's own buy before copying it. Off = none of the buy checks below run.", min: 0, max: 1, int: true, toggle: true },
  wash: { key: 'washMaxPct', label: 'Wash-trade block: skip if other wallets sold more than this % of what the trader got, in the same transaction (0 = off)', group: 'rug', short: 'Block wash trades over %', hint: "A fake buy: another wallet sells the same coin to the trader inside the same transaction. Every buy of the wallet that rugged you looked like this; none of the other 138 logged trades did. 0 = off.", min: 0, max: 100 },
  bagx: { key: 'bagMaxX', label: 'Skip small top-ups: skip if the trader already held more than this many times what it is buying now (0 = off)', group: 'rug', short: 'Skip top-ups over ×', hint: 'A trader adding a little to a big bag is late in its trade (and can dump the bag on you). In the replay these copies won 25% of the time. 0 = off.', min: 0, max: 100000 },
  bagsupply: { key: 'bagMaxSupplyPct', label: 'Insider bag: skip if the trader already held more than this % of all tokens before buying (0 = off)', group: 'rug', short: 'Skip insider bags over % of supply', hint: 'Off by default: in the replay it skipped as many winners as losers.', min: 0, max: 100 },
  minpool: { key: 'minPoolSol', label: 'Thin pool: skip if the pool the trader bought from holds less SOL than this (0 = off)', group: 'rug', short: 'Min pool SOL', hint: 'Off by default: in the replay it did not separate rugs from winners.', min: 0, max: 100000 },
  poolshare: { key: 'maxPoolSharePct', label: "Thin pool: skip if our buy would be more than this % of the pool's SOL (0 = off)", group: 'rug', short: "Max % of the pool's SOL", hint: 'Off by default.', min: 0, max: 100 },
  tradermax: { key: 'traderMaxOpen', label: 'At most this many open coins copied from one trader (0 = off)', group: 'rug', short: 'Max open coins per trader', hint: 'One trader (or one group of wallets) can never fill your book. 0 = off.', min: 0, max: 100, int: true },
  tradersol: { key: 'traderMaxSol', label: 'At most this much SOL open in coins copied from one trader (0 = off)', group: 'rug', short: 'Max SOL per trader', hint: 'Caps what one trader can lose you at once. 0 = off.', min: 0, max: 10000 },
  crash: { key: 'crashExitPct', label: 'Crash exit: sell at once if a coin fell this % since the last price check, and treat it as a rug (0 = off)', group: 'rug', short: 'Crash exit %', hint: 'Sells at once, pauses the trader and (if on) sells its other coins. 0 = off.', min: 0, max: 99 },
  rugpause: { key: 'rugPauseLossPct', label: "Circuit breaker: pause a trader as soon as one of its coins closes at this % loss or worse (0 = off)", group: 'rug', short: 'Pause trader after a loss of %', hint: 'One rug is enough: its next buys are not copied until you turn it back on in Wallets. 0 = off.', min: 0, max: 100 },
  rugsellall: { key: 'rugSellOthers', label: "Circuit breaker: when a trader is paused for a rug, also sell its other open coins (1 = on, 0 = off)", group: 'rug', short: "Sell the trader's other coins on a rug", hint: 'A group that rugs one coin usually rugs the others next.', min: 0, max: 1, int: true, toggle: true },
  rugcheck: { key: 'rugcheck', label: "RugCheck: also ask api.rugcheck.xyz and skip coins with a 'danger' rug risk (1 = on, 0 = off)", group: 'rug', short: 'Ask RugCheck too', hint: 'An extra outside check. A slow or failed answer never blocks a copy. It rated both coins that rugged you as low risk, so it is not the main check.', min: 0, max: 1, int: true, toggle: true },
  // v4.9.5 first-entry rule (per wallet: /firstentry NAME): the number of wins after which it stops.
  wincap: { key: 'firstEntryWinCap', label: 'First-entry rule: stop copying a wallet that has the rule after this many wins, until you turn it back on (1 or 2)', group: 'rug', short: 'First-entry rule: stop after N wins', hint: 'For wallets with the first-entry rule (/firstentry NAME): only their first buy of each coin is copied, and after this many wins they are not copied until you type /resume NAME. 1 or 2.', min: 1, max: 2, int: true },
  rebuy: { key: 'rebuyMaxRisePct', label: "Already up: don't buy a coin a second time once its price was this % above our first buy (0 = off)", group: 'rug', short: 'Already up: no 2nd buy after +N%', hint: "For every trader. Once a coin was this much above the price of our first buy of it (while we held it, when we sold, or when a trader buys it again), the bot doesn't buy it again. 0 = off.", min: 0, max: 1000, int: true },
  awake: { key: 'keepAwake', label: 'Keep the screen on (so the PC stays awake) while the Alex Bot window is open (1 = on, 0 = off)', group: 'rug', short: 'Keep the screen on', hint: 'On 17 Dec the PC slept for 8.5 hours with 4 coins open: nothing watched them. Works while the app window is open and not minimized; the sure fix is Windows sleep "Never" when plugged in.', min: 0, max: 1, int: true, toggle: true },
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
      // v4.9.0 Rug shield (RUG_* in .env override the defaults; the app's Settings override both).
      rugGuard: num('RUG_GUARD', RUG_DEFAULTS.rugGuard),
      washMaxPct: num('RUG_WASH_MAX_PCT', RUG_DEFAULTS.washMaxPct),
      bagMaxX: num('RUG_BAG_MAX_X', RUG_DEFAULTS.bagMaxX),
      bagMaxSupplyPct: num('RUG_BAG_MAX_SUPPLY_PCT', RUG_DEFAULTS.bagMaxSupplyPct),
      minPoolSol: num('RUG_MIN_POOL_SOL', RUG_DEFAULTS.minPoolSol),
      maxPoolSharePct: num('RUG_MAX_POOL_SHARE_PCT', RUG_DEFAULTS.maxPoolSharePct),
      traderMaxOpen: num('RUG_TRADER_MAX_OPEN', RUG_DEFAULTS.traderMaxOpen),
      traderMaxSol: num('RUG_TRADER_MAX_SOL', RUG_DEFAULTS.traderMaxSol),
      crashExitPct: num('RUG_CRASH_EXIT_PCT', RUG_DEFAULTS.crashExitPct),
      rugPauseLossPct: num('RUG_PAUSE_LOSS_PCT', RUG_DEFAULTS.rugPauseLossPct),
      rugSellOthers: num('RUG_SELL_OTHERS', RUG_DEFAULTS.rugSellOthers),
      rugcheck: num('RUGCHECK', RUG_DEFAULTS.rugcheck),
      keepAwake: num('KEEP_AWAKE', RUG_DEFAULTS.keepAwake),
      firstEntryWinCap: num('FIRST_ENTRY_WIN_CAP', RUG_DEFAULTS.firstEntryWinCap),
      rebuyMaxRisePct: num('REBUY_MAX_RISE_PCT', RUG_DEFAULTS.rebuyMaxRisePct),
      // v4.9.8: all off (or unchanged) by default.
      maxDipPct: num('MAX_DIP_PCT', 0),
      onlyPump: num('ONLY_PUMP', 0),
      noPool: num('NO_POOL_COINS', 1), // v4.14.0
      maxMcapSol: num('MAX_MCAP_SOL', 0),
      maxRise5Pct: num('MAX_RISE5_PCT', 0),
      copySells: num('COPY_SELLS', 1),
      copySellMinPct: num('COPY_SELL_MIN_PCT', 0),
      copySellWaitSec: num('COPY_SELL_WAIT_SEC', 0),
      liveStop: num('LIVE_STOP', 0), // v4.12.0
      morningHour: num('MORNING_REPORT_HOUR', 0), // v4.13.0
      timeStopMin: num('TIME_STOP_MIN', 0),
      timeStopPct: num('TIME_STOP_PCT', 0),
      ladderSellPct: num('LADDER_SELL_PCT', 50),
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
