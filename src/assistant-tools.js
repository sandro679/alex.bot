// What the chat brain is allowed to do. Each tool maps to a safe bot action.
// It can read everything and pause at once. Every other change it asks for (settings, wallets, buy
// sizes, resuming) only becomes an Approve button you tap (Step 1, src/policy.js); it PREPARES a sell
// the same way. It can't go live, change the hard limits or touch keys.

import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS, parseSetting } from './config.js';
import { isAddress } from './base58.js';
import { detectSwaps, describeTx, notTradeKind, FEE_KIND, SOL_MINT, USDC_MINT } from './parse.js';
import { MODES } from './trader.js';
import { teamStatus } from './team.js';
import { tripView, vsSummary } from './vs.js';
import { decide, Approvals } from './policy.js';
import { coinBooks, valueBooks, confidence, txCosts } from './accounting.js';

const round = (n, d = 4) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required });

export const TOOL_DEFINITIONS = [
  { name: 'get_overview', description: 'Mode (practice/live), paused or not, live feed status, bot wallet SOL balance, today\'s spending, counts, SOL price and all settings.', parameters: obj() },
  { name: 'list_positions', description: 'Tokens the bot holds right now (both modes), with cost, current value in SOL and profit %.', parameters: obj() },
  { name: 'get_today', description: "Today's numbers (in the user's time zone): buys and sells copied, closed profit, best and worst trader today, buys skipped and why, open positions.", parameters: obj() },
  { name: 'get_team', description: 'The bot is a team of 9 workers that run at the same time (watcher, copier, guard, exit checker, missed-sell checker, watchdog, reporter, phone/Telegram, AI). Returns each worker with its light (ok = working, warn = needs a look, off = switched off, error = not working), what it is doing and when it last worked. Use it when the user asks whether the bots / agents / workers / team are running, or whether something is wrong.', parameters: obj() },
  { name: 'list_wallets', description: 'Wallets the bot is copying: names, open positions, and each wallet\'s scorecard per mode (closed profit in SOL, wins/losses, buys copied, buys skipped). Use it to compare traders or answer "which wallet is best?".', parameters: obj() },
  { name: 'get_results', description: 'Profit/loss so far, win rate, the most recent trades, buys the bot skipped on purpose (with the reason: price ran away, scam filter...), and bot_vs_trader: for each finished coin our % next to the trader\'s own % on the same coin, why we sold (COPIED = the trader sold, STOP/TRAIL/TP/TIME = your exit rules, YOU, MISSED), and totals that say whether a loss came from the traders\' picks or the bot\'s side (buying after them, exit rules). Use it for "was it the bot or the traders?".', parameters: obj({ limit: { type: 'integer', description: 'How many recent trades (max 30)' } }) },
  {
    name: 'add_wallet',
    description: 'Start copying a Solana wallet.',
    parameters: obj({ address: { type: 'string', description: 'Solana wallet address' }, name: { type: 'string', description: 'Short nickname (optional)' } }, ['address']),
  },
  { name: 'remove_wallet', description: 'Stop copying a wallet.', parameters: obj({ wallet: { type: 'string', description: 'Nickname or address' } }, ['wallet']) },
  {
    name: 'set_wallet_size',
    description: "Give one copied wallet its own buy size in SOL (e.g. more on the best trader, less on a new one). 0 = go back to the normal size from settings.",
    parameters: obj({ wallet: { type: 'string', description: 'Nickname or address' }, sol: { type: 'number', description: 'SOL per copied buy for this wallet, or 0 to use the normal size' } }, ['wallet', 'sol']),
  },
  { name: 'rename_wallet', description: "Give a copied wallet a new nickname (its results, size and pause stay).", parameters: obj({ wallet: { type: 'string', description: 'Current nickname or address' }, name: { type: 'string', description: 'New nickname (max 30 characters)' } }, ['wallet', 'name']) },
  {
    name: 'set_wallet_chase',
    description: "Give one copied wallet its own price limit (v4.9.6): its buys are skipped only when the price is already more than this % above what it paid. Every other wallet keeps the normal \"chase\" setting. 0 = go back to the normal limit.",
    parameters: obj({ wallet: { type: 'string', description: 'Nickname or address' }, pct: { type: 'number', description: 'Price limit in % for this wallet (1-1000), or 0 to use the normal limit' } }, ['wallet', 'pct']),
  },
  {
    name: 'set_first_entry',
    description: "First-entry rule for one copied wallet (on/off). On: only the wallet's first buy of each coin is copied, that coin is never bought again (from anyone), the rug shield's wash and top-up checks are not used for it, and after N closed wins (setting wincap, 1 or 2) it is paused until resumed. The user taps Approve first.",
    parameters: obj({ wallet: { type: 'string', description: 'Nickname or address' }, on: { type: 'boolean' } }, ['wallet', 'on']),
  },
  { name: 'set_paused', description: 'Pause (true) or resume (false) copying new buys. Sells are always copied.', parameters: obj({ paused: { type: 'boolean' } }, ['paused']) },
  {
    name: 'change_setting',
    description: `Change a setting. Names: ${Object.entries(SETTINGS).map(([n, d]) => `${n} = ${d.label}`).join('; ')}.`,
    parameters: obj({ setting: { type: 'string', enum: Object.keys(SETTINGS) }, value: { type: 'number' } }, ['setting', 'value']),
  },
  {
    name: 'prepare_sell',
    description: 'Prepare selling a position (or "all"). This does NOT sell: the user gets a confirm button to tap.',
    parameters: obj({ token: { type: 'string', description: 'Symbol like BONK, the token address, the number from list_positions, or "all"' }, mode: { type: 'string', enum: MODES } }, ['token']),
  },
  {
    name: 'check_wallet',
    description: 'Look at a Solana wallet\'s recent buys and sells (any wallet, copied or not), to judge if it is worth copying.',
    parameters: obj({ address: { type: 'string' } }, ['address']),
  },
  { name: 'token_info', description: 'Name/symbol of a token and how many tokens 0.1 SOL buys right now.', parameters: obj({ mint: { type: 'string', description: 'Token address' } }, ['mint']) },
];

const RATE_LIMIT_WAIT_MS = 700;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * From a trader's detected buys and sells (oldest first), works out each coin they both bought
 * and sold: SOL spent vs SOL got back. USDC amounts are converted with the SOL price.
 */
export function roundTrips(events, solPriceUsd) {
  const per = new Map();
  for (const { t, ev } of [...events].sort((a, b) => a.t - b.t)) {
    const c = per.get(ev.mint) ?? { mint: ev.mint, spentSol: 0, gotSol: 0, buys: 0, sells: 0, unknown: false, held: 1, first: t, lastSell: t };
    if (ev.side === 'buy') {
      c.buys++;
      if (ev.sizeSol == null) c.unknown = true;
      else c.spentSol += ev.sizeSol;
    } else if (c.buys) {
      // Only sells after a buy we saw count (otherwise we don't know what the coins cost).
      c.sells++;
      c.lastSell = t;
      const sol = Math.max(0, ev.solChange ?? 0);
      const usd = Math.max(0, ev.usdChange ?? 0);
      if (usd && !solPriceUsd) c.unknown = true;
      c.gotSol += sol + (usd && solPriceUsd ? usd / solPriceUsd : 0);
      // Each sell sells a share of what was left, so the part sold so far is 1 − Π(1 − share).
      c.held *= 1 - Math.min(1, Math.max(0, ev.fraction ?? 1));
    } else {
      c.unmatched = (c.unmatched ?? 0) + 1;
    }
    per.set(ev.mint, c);
  }
  const r4 = (n) => Math.round(n * 1e4) / 1e4;
  const list = [];
  let unmatchedSells = 0;
  for (const c of per.values()) {
    unmatchedSells += c.unmatched ?? 0;
    if (!c.buys || !c.sells || c.unknown || !(c.spentSol > 0)) continue;
    // Only the part that was sold is scored: half sold for its cost is break-even, not −50%.
    const soldShare = c.held <= 0.03 ? 1 : 1 - c.held;
    const costSold = c.spentSol * soldShare;
    if (!(costSold > 0)) continue;
    list.push({ mint: c.mint, spent_sol: r4(c.spentSol), got_sol: r4(c.gotSol), sold_pct: Math.round(soldShare * 100), result_pct: Math.round((c.gotSol / costSold - 1) * 1000) / 10, fully_sold: soldShare === 1, profit_sol: r4(c.gotSol - costSold), hold_min: Math.max(0, Math.round((c.lastSell - c.first) / 60)) });
  }
  list.sort((a, b) => b.result_pct - a.result_pct);
  const won = list.filter((x) => x.result_pct > 0).length;
  return { list, won, lost: list.filter((x) => x.result_pct < 0).length, totalSol: r4(list.reduce((s, x) => s + x.profit_sol, 0)), unmatchedSells };
}

const GRADES = 'ABCDF';

/**
 * Wallet report card: turns a wallet check into a simple grade (A–F) with the reasons, so a
 * beginner can see before copying whether a trader is worth it. Rough by nature: it only sees
 * the recent Solana window.
 */
export function gradeWallet(r, now = Date.now()) {
  if (!r || r.error) return { grade: '?', score: null, verdict: r?.error ?? 'Could not check this wallet.', reasons: [] };
  const reasons = [];
  const good = (t) => reasons.push({ kind: 'good', text: t });
  const bad = (t) => reasons.push({ kind: 'bad', text: t });
  const info = (t) => reasons.push({ kind: 'info', text: t });
  if (!r.trades_found) {
    bad('No Solana buys or sells seen');
    return { grade: '?', score: null, verdict: `No ${r.looked_back_hours != null ? `Solana trades in the last ${r.looked_back_hours} hours` : 'recent Solana trades'}, so there is nothing to copy. They may trade on another chain, or not at the moment.`, reasons, finished: 0 };
  }
  let score = 50;
  const won = r.round_trips_won ?? 0;
  const n = won + (r.round_trips_lost ?? 0);
  const trips = r.round_trips ?? [];
  const lastAgeH = r.last_trade ? (now - Date.parse(r.last_trade)) / 3_600_000 : null;
  if (lastAgeH != null && lastAgeH <= 24) {
    score += 10;
    good('Traded in the last 24 hours');
  } else if (lastAgeH != null && lastAgeH > 72) {
    score -= 20;
    bad(`Last trade was ${Math.round(lastAgeH / 24)} days ago`);
  } else if (lastAgeH != null) {
    info(`Last trade about ${Math.round(lastAgeH)} h ago`);
  }
  let winRate = null;
  let avgResult = null;
  let medianResult = null;
  let oneCoin = false;
  if (n >= 3) {
    winRate = won / n;
    if (winRate >= 0.6) {
      score += 20;
      good(`Won ${won} of ${n} finished trades`);
    } else if (winRate >= 0.4) {
      score += 5;
      info(`Won ${won} of ${n} finished trades`);
    } else {
      score -= 20;
      bad(`Won only ${won} of ${n} finished trades`);
    }
    const results = trips.map((x) => x.result_pct).filter(Number.isFinite);
    avgResult = results.length ? results.reduce((a, b) => a + b, 0) / results.length : null;
    const sorted = [...results].sort((a, b) => a - b);
    medianResult = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
    const signed = (x) => `${x >= 0 ? '+' : ''}${Math.round(x)}%`;
    if (avgResult != null && avgResult > 20 && medianResult > 0) {
      score += 10;
      good(`Average result +${Math.round(avgResult)}% per coin`);
    } else if (avgResult != null && avgResult > 20) {
      // A big average with a typical coin that lost: one or two huge winners pull it up.
      info(`Average ${signed(avgResult)} per coin, but the typical coin ${medianResult < 0 ? 'lost' : 'broke even'} (${signed(medianResult)})`);
    } else if (avgResult != null && avgResult < -20) {
      score -= 15;
      bad(`Average result ${Math.round(avgResult)}% per coin`);
    }
    // Profit that stands on one coin: without their best trade they would be down.
    const total = r.round_trips_total_sol ?? 0;
    const best = trips.filter((x) => Number.isFinite(x.profit_sol)).sort((a, b) => b.profit_sol - a.profit_sol)[0];
    if (best && total > 0 && total - best.profit_sol < 0) {
      oneCoin = true;
      score -= 5;
      const name = typeof best.token === 'string' && best.token.startsWith('$') ? best.token : 'one coin';
      const without = Math.round((total - best.profit_sol) * 1e4) / 1e4;
      bad(`Most of the profit came from one coin (${name} ${signed(best.result_pct)}); without it they'd be down ${Math.abs(without)} SOL`);
    }
    if ((r.round_trips_total_sol ?? 0) > 0) {
      score += 10;
      good(`Up ${r.round_trips_total_sol} SOL on finished trades`);
    } else if ((r.round_trips_total_sol ?? 0) < 0) {
      score -= 10;
      bad(`Down ${Math.abs(r.round_trips_total_sol)} SOL on finished trades`);
    }
  } else if (n === 0) {
    const s = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    info(`Saw ${s(r.buys ?? 0, 'buy')} and ${s(r.sells ?? 0, 'sell')}, but no coin they both bought and sold`);
    const older = r.sells_without_buy_in_window ?? 0;
    if (older) info(`${s(older, 'sell')} ${older === 1 ? 'was' : 'were'} of coins bought before this window, so the result can't be seen`);
  } else {
    info(`Only ${n} finished trade${n === 1 ? '' : 's'} to judge, which is not enough yet`);
  }
  const holds = trips.map((x) => x.hold_min).filter(Number.isFinite).sort((a, b) => a - b);
  const medianHold = holds.length ? holds[Math.floor(holds.length / 2)] : null;
  if (medianHold != null) {
    const human = medianHold < 90 ? `${medianHold} min` : medianHold < 2880 ? `${Math.round(medianHold / 60)} h` : `${Math.round(medianHold / 1440)} days`;
    if (medianHold < 2) {
      score -= 15;
      bad('Sells within about 2 minutes: copies arrive too late for trades this fast');
    } else if (medianHold < 30) {
      score -= 5;
      info(`Usually holds about ${human}, which is quick`);
    } else {
      score += 5;
      good(`Usually holds about ${human}, which is easier to copy`);
    }
  }
  if ((r.trades_found ?? 0) >= 40 && r.hours_covered != null && r.hours_covered < 2) {
    score -= 10;
    bad('Trades very often (maybe a bot), which is hard to copy');
  }
  if (r.average_buy_sol != null && r.average_buy_sol < 0.05) {
    score -= 5;
    info('Their buys are tiny; the bot skips buys under your minimum');
  }
  if ((r.could_not_read ?? 0) > 10) info(`Couldn't read ${r.could_not_read} transactions, so the grade may be off`);
  // Step 3: coins still held count too. Realized, still held (unrealized) and net stay apart, a coin
  // without a price is "unavailable" (never 0), and the grade is capped: no A from realized results alone.
  const m = r.accounting ?? null;
  let cap = null; // the best grade allowed
  const capAt = (g) => {
    if (cap == null || GRADES.indexOf(g) > GRADES.indexOf(cap)) cap = g;
  };
  if (m) {
    const sol = (x) => `${Math.round(Math.abs(x) * 1e4) / 1e4}`;
    const coins = (k) => `${k} coin${k === 1 ? '' : 's'}`;
    if (m.unrealized_sol != null && m.realized_sol > 0 && m.net_sol < 0) {
      score -= 15;
      capAt('C');
      bad(`Coins still held are down ${sol(m.unrealized_sol)} SOL, so they are down ${sol(m.net_sol)} SOL overall (up ${sol(m.realized_sol)} SOL on what they sold)`);
    } else if (m.unrealized_sol != null && m.open_positions) {
      info(`Coins still held: ${m.unrealized_sol < 0 ? 'down' : 'up'} ${sol(m.unrealized_sol)} SOL on ${coins(m.open_positions - (m.unavailable ?? 0))}`);
    }
    if (m.unavailable > 0) {
      const text = `${coins(m.unavailable)} still held ${m.unavailable === 1 ? 'has' : 'have'} no price (unavailable): ${100 - (m.priced_pct ?? 0)}% of what they hold`;
      if ((m.priced_pct ?? 0) < 80) {
        capAt('C');
        bad(text);
      } else {
        capAt('B');
        info(text);
      }
    }
    if (m.confidence === 'low') capAt('C');
    else if (m.confidence === 'medium') capAt('B');
  }
  const extra = m ? { confidence: m.confidence, money: m } : {};
  if (n < 3 && !reasons.some((x) => x.kind === 'bad')) {
    // Too few finished trades to judge and no real warning: say so instead of a low grade that
    // reads like "don't copy" (lack of data is not a minus).
    info(n ? 'Check again in a few days, when more of their trades have finished' : 'They may hold coins for days. Check again later, and use their profile stats meanwhile');
    const what = n ? `only ${n} finished trade${n === 1 ? '' : 's'}` : 'no finished trades';
    return { grade: '?', score: null, verdict: `Can't grade yet: ${what} ${r.looked_back_hours != null ? `in the last ${r.looked_back_hours} h` : 'so far'}.`, reasons, finished: n, win_rate: null, avg_result_pct: null, median_hold_min: medianHold, total_sol: r.round_trips_total_sol ?? 0, ...extra };
  }
  score = Math.max(0, Math.min(100, score));
  let grade = score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 50 ? 'C' : score >= 35 ? 'D' : 'F';
  if ((n < 3 || oneCoin) && (grade === 'A' || grade === 'B')) grade = 'C';
  if (cap && GRADES.indexOf(grade) < GRADES.indexOf(cap)) grade = cap;
  const verdict =
    grade === 'A' || grade === 'B'
      ? 'Looks worth trying. Copy it in practice mode first and watch its scorecard.'
      : grade === 'C'
        ? oneCoin
          ? 'Mixed: their profit depends on rare big winners. Practice mode only, with a small size.'
          : 'Mixed. Practice mode only, with a small size.'
        : 'Not recommended to copy.';
  return { grade, score, verdict, reasons, finished: n, win_rate: winRate == null ? null : Math.round(winRate * 100), avg_result_pct: avgResult == null ? null : Math.round(avgResult), median_result_pct: medianResult == null ? null : Math.round(medianResult), one_coin: oneCoin || undefined, median_hold_min: medianHold, total_sol: r.round_trips_total_sol ?? 0, ...extra };
}

/** Runs fn over items, at most `limit` at a time, keeping the order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function createToolbox({ trader, keypair, stream, commands, dataDir = null, getBot = () => null }) {
  const t = trader;
  const rpc = t.rpc;

  const positionsOut = async () => {
    const out = {};
    for (const mode of MODES) {
      const list = t.positionsList(mode);
      const values = await Promise.all(list.map((p) => t.positionValue(p, { maxAgeMs: 10_000 }).catch(() => null)));
      out[mode] = list.map((p, i) => ({
        number: i + 1,
        token: p.symbol ? `$${p.symbol}` : p.mint,
        mint: p.mint,
        copied_from: t.walletName(p.source),
        cost_sol: round(p.costSol),
        value_sol: round(values[i]),
        profit_pct: values[i] != null && p.costSol > 0 ? round((values[i] / p.costSol - 1) * 100, 1) : null,
        held_minutes: Math.round((t.now() - p.openedAt) / 60_000),
      }));
    }
    return out;
  };

  const findPosition = (mode, token) => {
    const list = t.positionsList(mode);
    const q = String(token ?? '').trim().replace(/^\$/, '').toLowerCase();
    if (/^\d+$/.test(q)) return list[Number(q) - 1] ?? null;
    return list.find((p) => p.mint.toLowerCase() === q || p.symbol?.toLowerCase() === q) ?? null;
  };

  const handlers = {
    async get_overview() {
      const s = t.settings();
      return {
        mode: t.mode,
        paused: t.state.paused,
        live_feed_connected: stream?.isOpen?.() ?? null,
        bot_wallet_address: keypair?.address ?? null,
        bot_wallet_sol: t.solBalance != null ? round(Number(t.solBalance) / 1e9) : null,
        spent_today_sol: round(t.daily().spent[t.mode]),
        wallets_copied: Object.keys(t.state.wallets).length,
        open_positions: { practice: t.positionsList('practice').length, live: t.positionsList('live').length },
        sol_price_usd: round(t.solPriceUsd, 2),
        hard_limits_sol: { per_buy: t.hardLimits.maxBuySol, per_coin: t.hardLimits.maxCoinSol, per_day: t.hardLimits.maxDailySol, note: 'Set only in .env (HARD_MAX_BUY, HARD_MAX_COIN, HARD_MAX_DAILY). Nobody can change them from chat or the app.' },
        settings: Object.fromEntries(Object.entries(SETTINGS).map(([n, d]) => [n, { value: s[d.key], meaning: d.label }])),
      };
    },
    list_positions: positionsOut,
    async get_today() {
      const r = t.todayReport();
      return { ...r, closedPnlSol: round(r.closedPnlSol), spentSol: round(r.spentSol), best: r.best ? { ...r.best, pnlSol: round(r.best.pnlSol) } : null, worst: r.worst ? { ...r.worst, pnlSol: round(r.worst.pnlSol) } : null };
    },
    async get_team() {
      const bot = getBot();
      if (!bot) return { error: 'The team is still starting up. Try again in a few seconds.' };
      const now = t.now();
      const team = teamStatus(bot, now);
      return {
        working: team.filter((w) => w.status === 'ok').length,
        total: team.length,
        workers: team.map((w) => ({ name: w.name, light: w.status, doing: w.detail, job: w.job, last_worked_seconds_ago: w.lastAt ? Math.max(0, Math.round((now - w.lastAt) / 1000)) : null })),
        note: 'All workers run inside one Alex Bot program, so they stop when the computer it runs on is off or asleep. To keep them running while the PC is off, the bot can be moved to a small rented cloud server (README: "Running it 24/7 in the cloud").',
      };
    },
    async list_wallets() {
      return Object.entries(t.state.wallets).map(([address, w]) => ({
        name: w.name,
        address,
        fomo_usdc_watched: (w.tokenAccounts ?? []).length > 0,
        open_positions: MODES.reduce((n, m) => n + t.positionsList(m).filter((p) => p.source === address).length, 0),
        buy_sol: t.buySizeFor(t.mode, address).sol,
        buy_size_reason: t.buySizeFor(t.mode, address).why,
        own_buy_size: w.buySol != null,
        price_limit_pct: t.chaseLimitFor(address).pct, // v4.9.6: skip its buys above this % over its price
        own_price_limit: t.chaseLimitFor(address).own,
        paused_for_losing: !!w.paused && !w.pausedWhy,
        paused_why: w.paused ? (w.pausedWhy ?? 'losses') : null, // 'losses', 'rug' (rug shield) or 'wincap' (first-entry rule)
        first_entry_rule: !!w.firstEntry,
        first_entry_wins: w.firstEntry ? { won: w.feWins ?? 0, stop_after: t.firstEntryCap() } : null,
        copied_since_days: w.addedAt ? Math.round(((t.now() - w.addedAt) / 86_400_000) * 10) / 10 : null,
        // How copying this wallet has gone, per mode: closed profit, wins/losses, buys we skipped.
        results: Object.fromEntries(
          MODES.map((m) => {
            const sc = t.state.walletStats?.[m]?.[address];
            return [m, sc ? { ...sc, realizedSol: round(sc.realizedSol) } : null];
          }),
        ),
      }));
    },
    async get_results({ limit = 10 }) {
      const n = Math.max(1, Math.min(30, Number(limit) || 10));
      return {
        current_mode: t.mode,
        stats: Object.fromEntries(MODES.map((m) => [m, { ...t.state.stats[m], realizedSol: round(t.state.stats[m].realizedSol) }])),
        recent_trades: t.state.history.slice(-n).reverse().map((h) => ({
          minutes_ago: Math.round((t.now() - h.t) / 60_000),
          mode: h.mode,
          side: h.side,
          token: h.symbol ? `$${h.symbol}` : h.mint,
          sol: round(h.sol),
          profit_sol: h.side === 'sell' ? round(h.pnlSol) : undefined,
          copied_from: h.source ? t.walletName(h.source) : undefined,
          reason: h.reason,
          seconds_after_trader: h.lagSec,
          price_vs_trader_pct: h.gapPct,
        })),
        bot_vs_trader: (() => {
          const trips = t.state.trips?.[t.mode] ?? [];
          const sum = vsSummary(trips);
          return {
            mode: t.mode,
            coins_compared: sum.coins,
            waiting_for_trader_to_sell: sum.waiting,
            bot_profit_sol: sum.botSol,
            with_traders_own_results_sol: sum.traderSol,
            bot_part_sol: sum.botPartSol,
            conclusion: sum.mostly,
            coins: trips.slice(-n).reverse().map((x) => {
              const v = tripView(x, t.walletName(x.source));
              return { token: v.symbol ? `$${v.symbol}` : v.mint, trader: v.name, sold_because: v.tag, bot_pct: round(v.botPct * 100, 1), trader_pct: v.traderPct == null ? null : round(v.traderPct * 100, 1), trader_pct_is_rough: v.approx || undefined, trader_still_holds: !v.traderOut || undefined, bought_above_trader_pct: v.entryGapPct, verdict: v.verdict };
            }),
          };
        })(),
        skipped_buys: (t.state.skips ?? []).slice(-n).reverse().map((k) => ({
          minutes_ago: Math.round((t.now() - k.t) / 60_000),
          mode: k.mode,
          token: k.mint,
          trader: t.walletName(k.source),
          why: k.reason,
        })),
      };
    },
    async add_wallet({ address, name }) {
      const a = String(address ?? '').trim();
      if (!isAddress(a)) return { error: 'Not a valid Solana wallet address' };
      if (keypair && a === keypair.address) return { error: "That is the bot's own wallet" };
      if (!t.state.wallets[a] && Object.keys(t.state.wallets).length >= 25) return { error: 'Already copying 25 wallets' };
      let nm = String(name ?? '').trim().slice(0, 30) || (t.state.wallets[a]?.name ?? commands?.nextName?.() ?? 'wallet');
      const clash = t.findWallet(nm);
      if (clash && clash !== a) nm = `${nm}-${a.slice(0, 4)}`;
      const w = await t.addWallet(a, nm);
      return { ok: true, name: w.name, also_watching_usdc_for_fomo: (w.tokenAccounts ?? []).length > 0, buy_size_sol: t.settings().buySol, mode: t.mode };
    },
    async remove_wallet({ wallet }) {
      const a = t.findWallet(wallet);
      if (!a) return { error: 'No copied wallet with that name or address', copied: Object.values(t.state.wallets).map((w) => w.name) };
      const name = t.walletName(a);
      const open = MODES.reduce((n, m) => n + t.positionsList(m).filter((p) => p.source === a).length, 0);
      t.removeWallet(a);
      return { ok: true, removed: name, open_positions_left_from_it: open, note: open ? 'Their sells are no longer copied; the user should sell these manually.' : undefined };
    },
    async set_wallet_size({ wallet, sol }) {
      const a = t.findWallet(wallet);
      if (!a) return { error: 'No copied wallet with that name or address', copied: Object.values(t.state.wallets).map((w) => w.name) };
      try {
        const v = t.setWalletBuySol(a, sol);
        return { ok: true, wallet: t.walletName(a), buy_sol: v ?? t.settings().buySol, own_size: v != null };
      } catch (e) {
        return { error: e.message };
      }
    },
    async rename_wallet({ wallet, name }) {
      const a = t.findWallet(wallet);
      if (!a) return { error: 'No copied wallet with that name or address', copied: Object.values(t.state.wallets).map((w) => w.name) };
      const old = t.walletName(a);
      try {
        return { ok: true, old_name: old, new_name: t.renameWallet(a, name) };
      } catch (e) {
        return { error: e.message };
      }
    },
    async set_wallet_chase({ wallet, pct }) {
      const a = t.findWallet(wallet);
      if (!a) return unknownWallet();
      try {
        const v = t.setWalletChasePct(a, pct);
        return { ok: true, wallet: t.walletName(a), price_limit_pct: t.chaseLimitFor(a).pct, own_limit: v != null };
      } catch (e) {
        return { error: e.message };
      }
    },
    async set_first_entry({ wallet, on }) {
      const a = t.findWallet(wallet);
      if (!a) return unknownWallet();
      return { ok: true, wallet: t.walletName(a), first_entry_rule: t.setFirstEntry(a, !!on), stop_after_wins: t.firstEntryCap() };
    },
    async set_paused({ paused }) {
      t.setPaused(!!paused);
      return { ok: true, paused: !!paused };
    },
    async change_setting({ setting, value }) {
      const r = parseSetting(setting, value);
      if (r.error) return { error: r.error };
      const before = t.settings()[r.key];
      t.state.overrides[r.key] = r.value;
      t.store.save();
      return { ok: true, setting: r.def.label, before, after: r.value };
    },
    async prepare_sell({ token, mode }, actions) {
      const m = MODES.includes(mode) ? mode : t.positionsList(t.mode).length ? t.mode : MODES.find((x) => t.positionsList(x).length) ?? t.mode;
      if (String(token).toLowerCase() === 'all') {
        const n = t.positionsList(m).length;
        if (!n) return { error: `No open ${m} positions` };
        actions.push({ kind: 'sell_all', mode: m, label: `Sell all ${n} ${m} positions` });
        return { ok: true, waiting_for_user_to_tap_confirm: true, positions: n, mode: m };
      }
      const p = findPosition(m, token);
      if (!p) return { error: `No open ${m} position matching "${token}"`, open: t.positionsList(m).map((x) => x.symbol ?? x.mint) };
      const value = await t.positionValue(p).catch(() => null);
      actions.push({ kind: 'sell', mode: m, mint: p.mint, label: `Sell ${p.symbol ? `$${p.symbol}` : 'it'}${m === 'live' ? ' (real money)' : ''}` });
      return { ok: true, waiting_for_user_to_tap_confirm: true, token: p.symbol ? `$${p.symbol}` : p.mint, mode: m, cost_sol: round(p.costSol), value_now_sol: round(value) };
    },
    async check_wallet({ address }) {
      const a = String(address ?? '').trim();
      if (!isAddress(a)) return { error: 'Not a valid Solana wallet address' };
      // A trader's own trades mention their wallet. Their USDC account is also touched by every
      // Fomo fee they earn from other people's trades (dozens an hour for popular traders), so it
      // only gets a few extra slots: otherwise those fees push the real trades out of view.
      const usdc = await rpc.getTokenAccountAddresses(a, USDC_MINT).catch(() => []);
      const own = await rpc.getSignaturesForAddress(a, 45).catch(() => []);
      const extra = (await Promise.all(usdc.slice(0, 2).map((x) => rpc.getSignaturesForAddress(x, 5).catch(() => [])))).flat();
      const seen = new Set();
      const sigs = [...own, ...extra]
        .filter((s) => !s.err && !seen.has(s.signature) && seen.add(s.signature))
        .sort((x, y) => (y.blockTime ?? 0) - (x.blockTime ?? 0))
        .slice(0, 50);
      // Gently: the free Helius plan rate-limits bursts, and live copying shares the same key.
      const read = await mapLimit(sigs, 2, async (s) => {
        for (let attempt = 0; ; attempt++) {
          try {
            const tx = await rpc.getTransaction(s.signature);
            return tx ? { s, tx } : { s, error: 'not found' };
          } catch (e) {
            const limited = e.code === 429 || e.code === -32429 || /rate.?limit|too many requests/i.test(e.message);
            if (!limited || attempt >= 4) return { s, error: e.message };
            await sleep(RATE_LIMIT_WAIT_MS * (attempt + 1));
          }
        }
      });
      const trades = [];
      const raw = []; // the detected events with their time, for the round-trip maths
      const booked = []; // Step 3: the same trades with amounts, fees and tips, for the accounting module
      let unreadable = 0;
      let readError = null;
      let notTrades = 0;
      let fomoTxs = 0;
      let fomoNoTrade = 0;
      const kinds = {};
      const report = [];
      for (const { s, tx, error } of read) {
        const when = s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null;
        if (error) {
          unreadable++;
          readError ??= error;
          report.push({ signature: s.signature, when, error });
          continue;
        }
        const events = detectSwaps(tx, a, { solPriceUsd: t.solPriceUsd });
        const d = describeTx(tx, a);
        if (d.paidBy === 'FOMO') fomoTxs++;
        const feeOnly = !events.length && notTradeKind(d) === FEE_KIND;
        const kind = events.length ? events.map((e) => e.side).join('+') : notTradeKind(d);
        report.push({ signature: s.signature, when, kind, ...d });
        if (!events.length) {
          notTrades++;
          kinds[kind] = (kinds[kind] ?? 0) + 1;
          if (d.paidBy === 'FOMO' && !feeOnly) fomoNoTrade++;
        }
        const costs = events.length ? txCosts(tx, a) : null;
        events.forEach((ev, i) => booked.push({ t: s.blockTime ?? 0, side: ev.side, mint: ev.mint, amount: ev.amount, sol: ev.sizeSol, fee: i ? 0 : costs.fee, tip: i ? 0 : costs.tip }));
        for (const ev of events) {
          raw.push({ t: s.blockTime ?? 0, ev });
          trades.push({ when: s.blockTime ? new Date(s.blockTime * 1000).toISOString() : null, side: ev.side, mint: ev.mint, size_sol: round(ev.sizeSol, 3), sold_share_pct: ev.side === 'sell' ? Math.round(ev.fraction * 100) : undefined });
        }
      }
      const mints = [...new Set(trades.map((x) => x.mint))].slice(0, 8);
      const names = Object.fromEntries(await Promise.all(mints.map(async (m) => [m, (await rpc.getTokenInfo(m).catch(() => null))?.symbol ?? null])));
      for (const tr of trades) tr.token = names[tr.mint] ? `$${names[tr.mint]}` : tr.mint;
      const times = trades.map((x) => Date.parse(x.when)).filter(Number.isFinite);
      const spanH = times.length > 1 ? (Math.max(...times) - Math.min(...times)) / 3_600_000 : null;
      const oldest = sigs.reduce((m, s) => (s.blockTime && s.blockTime < m ? s.blockTime : m), Infinity);
      const buys = trades.filter((x) => x.side === 'buy');
      const trips = roundTrips(raw, t.solPriceUsd);
      for (const r of trips.list) r.token = names[r.mint] ? `${names[r.mint]}` : r.mint;
      // Step 3: coins still held are valued with a sell quote for the amount bought in this window (at
      // most 8, the largest first); no quote = unavailable. Quotes only: nothing is ever bought or sold.
      const books = coinBooks(booked);
      const open = [...books.coins.values()].filter((c) => !c.unknown && c.held > 0n).sort((x, y) => y.costSol - x.costSol);
      const quotes = new Map(
        await mapLimit(open.slice(0, 8), 2, async (c) => {
          try {
            return [c.mint, Number(await t.jupiter.quoteOut(c.mint, SOL_MINT, c.held)) / 1e9];
          } catch {
            return [c.mint, null];
          }
        }),
      );
      const money = valueBooks(books, quotes);
      // A detailed report on disk, so a puzzling result can be sent to whoever helps with the bot.
      let reportFile = null;
      if (dataDir) {
        try {
          fs.mkdirSync(dataDir, { recursive: true });
          reportFile = path.join(dataDir, `wallet-check-${a.slice(0, 8)}.json`);
          fs.writeFileSync(reportFile, JSON.stringify({ wallet: a, checkedAt: new Date(t.now()).toISOString(), usdcAccounts: usdc, transactions: report }, null, 1));
        } catch {
          reportFile = null;
        }
      }
      const result = {
        looked_at_transactions: sigs.length,
        looked_back_hours: Number.isFinite(oldest) ? round((t.now() - oldest * 1000) / 3_600_000, 1) : null,
        could_not_read: unreadable,
        read_error: readError,
        not_trades: notTrades,
        not_trade_kinds: kinds,
        fomo_app_transactions: fomoTxs,
        fomo_transactions_not_understood: fomoNoTrade,
        report_file: reportFile,
        trades_found: trades.length,
        buys: buys.length,
        sells: trades.length - buys.length,
        different_tokens: new Set(trades.map((x) => x.mint)).size,
        average_buy_sol: buys.length ? round(buys.reduce((s, x) => s + (x.size_sol ?? 0), 0) / buys.length, 3) : null,
        hours_covered: spanH != null ? round(spanH, 1) : null,
        last_trade: times.length ? new Date(Math.max(...times)).toISOString() : null,
        // The trader's own results on coins they both bought and sold in this window (rough: fees and
        // partial sells make it approximate; coins bought before the window can't be scored).
        round_trips: trips.list.slice(0, 10).map(({ mint, ...r }) => r),
        round_trips_won: trips.won,
        round_trips_lost: trips.lost,
        round_trips_total_sol: trips.totalSol,
        sells_without_buy_in_window: trips.unmatchedSells,
        // Step 3 (average cost, the trader's own fees and tips included): realized, still held and net apart.
        accounting: {
          realized_sol: round(money.realizedSol, 9),
          unrealized_sol: money.unrealizedSol == null ? null : round(money.unrealizedSol, 9),
          net_sol: round(money.netSol, 9),
          net_complete: money.netComplete,
          open_positions: money.openPositions,
          unavailable: money.unpricedCount,
          priced_pct: Math.round(money.pricedShare * 100),
          finished: money.finished,
          confidence: confidence({ finished: money.finished, pricedShare: money.pricedShare, unreadable }),
          fees_sol: round(money.feesSol, 9),
          tips_sol: round(money.tipsSol, 9),
          unknown_coins: money.unknownCoins || undefined,
        },
        already_copied: !!t.state.wallets[a],
        recent: trades.slice(0, 15),
        note:
          'Only recent Solana activity; profit per token is not calculated. ' +
          '"not_trades" are transactions with no buy or sell: usually spam (junk airdrops, tiny fake transfers), deposits or account setup. ' +
          'If could_not_read is above 0, the bot had trouble reading the blockchain: tell the user plainly and show read_error. ' +
          'Fomo pays popular traders a small USDC fee when other people trade; those are listed as "fee from someone else\'s Fomo trade" and are not trades. ' +
          'Big "money out" transfers often mean the trader moved money to another chain or to perps, which this bot cannot copy. ' +
          'If fomo_transactions_not_understood is above 0, say: "some Fomo transactions were not recognised as trades" and give the report_file path so they can send it to whoever helps them with the bot. ' +
          'Briefly list not_trade_kinds in plain words. ' +
          'If there are no trades, say how far back you looked (looked_back_hours). Fomo traders may also trade on Base, BNB Chain or Monad, which this bot cannot copy. ' +
          'round_trips show how the trader did on coins they bought AND sold in this window (result_pct per coin); use them to judge the trader, but say they are rough and only cover this window. ' +
          'Very frequent tiny trades usually mean a bot that is hard to copy. ' +
          'report_card is a simple A–F grade with the reasons (good / bad / info); lead with the grade and verdict, then the reasons, and say it is rough and only covers this window. ' +
          'accounting keeps realized (sold), unrealized (coins still held, valued by a sell quote) and net apart; unrealized_sol null or unavailable > 0 means some held coins have no price: say "unavailable", never 0. Mention the confidence.',
      };
      result.report_card = gradeWallet(result, t.now());
      return result;
    },
    async token_info({ mint }) {
      const m = String(mint ?? '').trim();
      if (!isAddress(m)) return { error: 'Not a valid token address' };
      const info = await rpc.getTokenInfo(m).catch(() => null);
      let tokensFor01 = null;
      try {
        tokensFor01 = (await t.jupiter.quoteOut(SOL_MINT, m, 100_000_000n)).toString();
      } catch (e) {
        return { symbol: info?.symbol ?? null, name: info?.name ?? null, price_error: e.message };
      }
      return { symbol: info?.symbol ?? null, name: info?.name ?? null, raw_tokens_for_0_1_sol: tokensFor01, bot_holds_it: MODES.filter((x) => t.book(x)[m]) };
    },
  };

  // Step 1: every AI tool call passes the policy first. Changes wait for your tap.
  const approvals = new Approvals({ now: () => t.now() });
  // 4e: the emergency stop cancels every pending approval at once (the trader announces the stop;
  // the toolbox itself offers no extra way in).
  t.on?.('emergency-stop', (info) => {
    info.cancelledApprovals = (info.cancelledApprovals ?? 0) + approvals.cancelAll();
  });
  // Wallet changes are bound to the address (M3): the button shows the name and the address, and the tap
  // acts on that address only, even if names change in between.
  const nameOf = (w) => {
    const a = t.findWallet(w);
    return a ? `${t.walletName(a)} (${a})` : w;
  };
  const WALLET_TOOLS = ['remove_wallet', 'set_wallet_size', 'rename_wallet', 'set_first_entry', 'set_wallet_chase'];
  const check = (name, input) => decide(name, input, { hardLimits: t.hardLimits, walletName: nameOf, emergencyStop: !!t.emergencyStop?.() });
  const unknownWallet = () => ({ error: 'No copied wallet with that name or address', copied: Object.values(t.state.wallets).map((w) => w.name) });
  const precheck = (name, input) => {
    if (name === 'add_wallet') {
      if (keypair && input.address === keypair.address) return { error: "That is the bot's own wallet" };
      if (!t.state.wallets[input.address] && Object.keys(t.state.wallets).length >= 25) return { error: 'Already copying 25 wallets' };
    }
    if (WALLET_TOOLS.includes(name) && !t.state.wallets[input.wallet]) return unknownWallet();
    return null;
  };

  return {
    definitions: TOOL_DEFINITIONS,
    async run(name, input, actions = []) {
      if (WALLET_TOOLS.includes(name) && input && typeof input === 'object') {
        const a = t.findWallet(String(input.wallet ?? '').trim());
        if (!a) return unknownWallet();
        input = { ...input, wallet: a };
      }
      const d = check(name, input);
      if (d.verdict === 'refuse') return { error: d.reason, ...(d.safety ? { refused_by_safety_rule: true } : {}) };
      if (d.verdict === 'approve') {
        // A change that couldn't work anyway (unknown wallet, the bot's own wallet, too many wallets) is
        // refused at once instead of becoming a button.
        const bad = precheck(name, d.input);
        if (bad) return bad;
        const a = approvals.create({ tool: name, input: d.input, summary: d.summary });
        actions.push({ kind: 'approve', id: a.id, label: d.summary, expiresAt: a.expiresAt });
        return { ok: true, nothing_changed_yet: true, waiting_for_user_to_tap_approve: true, change: d.summary, approval_expires_in_minutes: Math.round(approvals.ttlMs / 60_000) };
      }
      const fn = handlers[name];
      if (!fn) return { error: `Unknown tool ${name}` };
      return fn(input ?? {}, actions);
    },
    /** Your tap on Approve: runs exactly the change that was shown, once, if it is still allowed. */
    async approve(id) {
      const r = approvals.take(id);
      if (r.error) return { error: r.error };
      const { tool, input, summary } = r.item;
      const again = check(tool, input); // the rules are checked again at the moment of your tap
      if (again.verdict === 'refuse') return { error: `Not done: ${again.reason}`, summary };
      const bad = precheck(tool, input);
      if (bad) return { error: `Not done: ${bad.error}`, summary };
      const out = await handlers[tool]({ ...input }, []);
      return out?.error ? { error: out.error, summary } : { ok: true, summary, result: out };
    },
    /** Your "No". Says truthfully what happened if the change was already done or gone. */
    decline(id) {
      const was = approvals.decline(id);
      const message = {
        pending: 'OK, nothing was changed.',
        declined: 'You already said no. Nothing was changed.',
        used: 'This change was already approved and made.',
        expired: 'This approval had already expired. Nothing was changed.',
        unknown: 'This approval is unknown or was cancelled by a restart. Nothing was changed.',
        cancelled: 'This approval was cancelled by the emergency stop. Nothing was changed.',
      }[was];
      return { ok: true, message };
    },
  };
}
