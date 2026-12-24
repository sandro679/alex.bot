// The copy-trading engine: decides what to copy, places the trades (or simulates them in
// practice mode), tracks positions and results, and applies your safety limits.

import { EventEmitter } from 'node:events';
import { detectSwaps, SOL_MINT, USDC_MINT } from './parse.js';
import { signTransaction } from './wallet.js';
import { orderError } from './jupiter.js';
import { esc, short, fmtSol, fmtSigned, fmtToken, pct, chartLink, txLink, tokenName, modeLabel } from './format.js';
import { tripView } from './vs.js';
import { hardLimitsFrom } from './policy.js';
import { stopOf, exitDecision, newOfferId, RESUME_OFFER_MS, MANUAL_CONFIRM_MS } from './emergency.js';
import { judgeMint, judgeSellBack, describeChecks, VERDICT_LABEL, SAFE_CACHE_MS, BLOCKED_CACHE_MS, RETRY_WAIT_MS } from './scam-filter.js';
import { LIVE_LOCK, liveLocked, liveSwitchRefusal, recordBlockedExit, blockedExitAlert, alertButton } from './wallet-identity.js';
import { readTraderBuy, judgeTraderBuy, judgeRugCheck, exposureBlock, crashed, isRugLoss } from './rug-guard.js';
import { LAUNCHPAD_SUPPLY_RAW, launchpadOf, coinTypeBlock, poolBlock, marketCapSol, marketCapBlock, usesCurve, poolTokensIn, rise5, riseBlock } from './entry-rules.js';
import { curveAddress, readCurve, curveValueSol } from './curve-price.js';

const LAMPORTS_PER_SOL = 1e9;
export const MODES = ['live', 'practice'];

// Scam filter. Token-2022 features that let a coin's creator take, freeze or block your tokens:
export const TRAIL_ARM = 1.2; // the trailing stop starts working once a position is up 20%
// Step 4b (approved 30 Nov): a buy the trader paid for in dollars (USDC/USDT) is only copied with a fresh
// SOL price, because its size in SOL (the minimum-size check and the trader's price) is worked out with it.
// The price refreshes every 10 minutes; older than 20 minutes (one missed refresh) counts as stale.
export const SOL_PRICE_MAX_AGE_MS = 20 * 60_000;
const USD_PAID_MIN = 0.5; // dollars; smaller changes are rounding/fees, as in parse.js
// Step 4c (approved 30 Nov): a copied buy is skipped when the trader's trade is older than 120 s by the
// time the bot would buy (a late copy buys at a different price). Sells are never skipped for age:
// skipping an exit would leave the bot holding a coin the trader already left.
export const MAX_COPY_AGE_MS = 120_000;
// v4.9.0: a gap this long between two ticks of the clock check means the computer slept (or the bot froze).
export const SLEEP_GAP_MS = 3 * 60_000;
/** v4.9.5 first-entry rule: how many coins a wallet's "seen" and "bought" lists keep (wallet6: ~150 coins in 2 months). */
export const FE_KEEP = 2000;
/** v4.10.0: a price asked from the feed's hint and older than this when it is needed is asked again. */
export const EARLY_QUOTE_MAX_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A coin's name as plain text (no HTML), for reasons that are escaped later. */
/** v4.9.5: why a wallet is paused, in words (its pausedWhy; none = too many losses in a row). */
/** v4.9.5 "already up" rule: how many coins' first-buy prices are kept per mode (the oldest go first). */
export const FIRST_BUYS_KEEP = 3000;
export const PAUSE_WHY = { rug: 'by the rug shield', wincap: 'by the first-entry rule after its wins', losses: 'too many losses in a row' };
const plainName = (pos) => (pos?.symbol ? `$${pos.symbol}` : short(pos?.mint ?? ''));
const minBig = (a, b) => (a < b ? a : b);

/**
 * R1.3: the raw amount a live sale of `fraction` would sell: the whole on-chain balance for a full
 * sale (the recorded amount if it couldn't be read), otherwise that share of the recorded amount,
 * capped by the balance. Pure: live sales stay locked until R4, which tests their execution.
 */
export function liveSaleAmount({ fraction, posAmount, onChain = null }) {
  const share = (base) => (base * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
  const base = onChain ?? posAmount;
  return fraction >= 1 ? base : minBig(base, share(posAmount));
}

/**
 * R1.3: the position record for a buy (pure). Live positions also record the public address of
 * the wallet that bought (`buyWallet`): it proves which wallet made the buy, nothing more.
 */
export function buildPosition({ mode, ev, result, info, owner, signature, now, gap, traderPrice, wallet = null }) {
  const costSol = Number(result.inAmount) / LAMPORTS_PER_SOL;
  return {
    mint: ev.mint,
    symbol: info?.symbol ?? null,
    name: info?.name ?? null,
    decimals: ev.decimals,
    amount: result.outAmount.toString(),
    costSol,
    peakSol: costSol,
    realizedSol: 0,
    source: owner,
    openedAt: now,
    buyTx: result.signature,
    traderTx: signature,
    entryGapPct: gap != null ? Math.round(gap * 1000) / 10 : null,
    boughtSol: costSol, // never changes: what the whole position cost, for "bot vs trader"
    // What the trader paid and later gets back for this coin (their own result, next to ours).
    trader: { buyPrice: traderPrice, buyAmount: ev.amount.toString(), soldAmount: '0', soldSol: 0, out: false },
    ...(mode === 'live' ? { buyWallet: wallet } : {}),
  };
}

/** Adds one of the trader's sells to what they got back for a coin. */
function addTraderSell(t, ev, now) {
  t.soldAmount = (BigInt(t.soldAmount ?? '0') + ev.amount).toString();
  if (ev.sizeSol != null) t.soldSol = (t.soldSol ?? 0) + ev.sizeSol;
  else t.unpriced = true;
  if ((ev.fraction ?? 1) >= 0.97) t.out = true;
  t.lastSellAt = now;
}

export class CopyTrader extends EventEmitter {
  constructor({ store, rpc, jupiter, keypair = null, notify = async () => {}, log = console, defaults, timezone = 'Asia/Tbilisi', now = () => Date.now(), summaryHour = 21, hardLimits = {}, rugcheck = null }) {
    super();
    // Step 1: hard limits per buy, per coin and per day. From .env only (defaults otherwise), checked and
    // frozen here; nothing at runtime can change them, and every buy below stays under them.
    this.hardLimits = hardLimitsFrom(hardLimits);
    this.store = store;
    this.rpc = rpc;
    this.jupiter = jupiter;
    this.keypair = keypair;
    this.notify = async (text, extra) => {
      try {
        await notify(text, extra);
      } catch (e) {
        log.error(`notify: ${e.message}`);
      }
    };
    this.log = log;
    this.defaults = defaults;
    this.now = now;
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
      this.timezone = timezone;
    } catch {
      log.warn(`Unknown TIMEZONE "${timezone}", using UTC`);
      this.timezone = 'UTC';
    }
    this.seen = new Map(); // "signature:owner" we already handled
    // For the dashboard: what the Watcher has read this session, and when each wallet last did something.
    this.counters = { txSeen: 0, tradesSeen: 0 };
    this.walletActivity = {};
    this.inFlight = new Map(); // "mode:mint" -> running trade
    this.early = new Map(); // v4.10.0: "signature:owner" -> answers asked when the feed named the coin (askEarly)
    this.reservedBuys = new Map(); // "mode:mint" -> SOL reserved by a buy still running (daily limit)
    this.reservedOwner = new Map(); // "mode:mint" -> the trader whose buy that is (v4.9.0 exposure per trader)
    this.rugcheck = rugcheck; // v4.9.0: optional outside opinion (src/rugcheck.js); null = not asked
    this.rugBreaking = new Set(); // traders whose circuit breaker is running (never twice at once)
    this.supplyCache = new Map(); // mint -> raw total supply (for the insider-bag check, when it is on)
    this.sleepGap = null; // v4.9.0: the last time the computer slept with the bot running { from, to, ms }
    this.solPriceUsd = null;
    this.solPriceAt = null; // when solPriceUsd was last refreshed (step 4b)
    this.solBalance = null; // lamports in the bot wallet
    this.timers = [];
    this.checkingExits = false;
    this.exitBusy = new Set(); // v4.12.0: "mode:mint" whose exit is being decided (20-second check or live price)
    this.liveWait = new Map(); // v4.12.0: "mode:mint" -> no new live check before this time
    this.watchedCurves = '';
    this.reconciling = false;
    this.mintCache = new Map(); // mint -> { at, result } from the scam filter (PASSED 60 s, BLOCKED 10 min)
    this.summaryHour = summaryHour; // evening summary in Telegram (-1 = off)
  }

  get state() {
    return this.store.data;
  }

  get mode() {
    return this.state.mode;
  }

  settings() {
    return { ...this.defaults, ...this.state.overrides };
  }

  book(mode = this.mode) {
    return this.state.positions[mode];
  }

  positionsList(mode = this.mode) {
    return Object.values(this.book(mode)).sort((a, b) => a.openedAt - b.openedAt);
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    const safe = (fn, name) => () => fn.call(this).catch((e) => this.log.error(`${name}: ${e.message}`));
    this.store.backup?.(this.today());
    this.prepareTraderTracking();
    safe(this.refreshSolPrice, 'sol price')();
    safe(this.refreshBalance, 'balance')();
    safe(this.refreshWatchAccounts, 'watch accounts')();
    this.timers.push(setInterval(safe(this.refreshSolPrice, 'sol price'), 10 * 60_000));
    this.timers.push(setInterval(safe(this.refreshBalance, 'balance'), 30_000));
    this.timers.push(setInterval(safe(this.checkExits, 'stop-loss/take-profit'), 20_000));
    this.timers.push(setInterval(() => this.syncPriceWatch(), 1000)); // v4.12.0
    this.timers.push(setInterval(safe(this.samplePrices, 'price samples'), 60_000));
    this.timers.push(setInterval(safe(this.reconcile, 'reconcile'), 3 * 60_000));
    this.timers.push(setInterval(safe(this.refreshWatchAccounts, 'watch accounts'), 30 * 60_000));
    this.timers.push(setInterval(safe(this.maybeSendSummary, 'daily summary'), 60_000));
    this.timers.push(setInterval(safe(this.maybeSendMorning, 'morning report'), 60_000));
    this.lastClockAt = this.now();
    this.timers.push(setInterval(safe(this.watchClock, 'clock'), 30_000));
    this.timers.push(setTimeout(safe(this.reconcile, 'reconcile'), 20_000));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  // ---------------------------------------------------------------- wallets to copy

  /** Every address the stream should watch → the wallet it belongs to. */
  watchMap() {
    const map = new Map();
    for (const [addr, w] of Object.entries(this.state.wallets)) {
      map.set(addr, addr);
      // Fomo trades are signed by Fomo's relayer, so the trader's wallet may not appear in the
      // transaction at all. Their USDC token account always does, so we watch that too.
      for (const ta of w.tokenAccounts ?? []) map.set(ta, addr);
    }
    return map;
  }

  emitWatch() {
    this.emit('watch', this.watchMap());
  }

  async loadTokenAccounts(address) {
    try {
      return await this.rpc.getTokenAccountAddresses(address, USDC_MINT);
    } catch (e) {
      this.log.warn(`Could not load USDC accounts of ${short(address)}: ${e.message}`);
      return null;
    }
  }

  async refreshWatchAccounts() {
    let changed = false;
    for (const [addr, w] of Object.entries(this.state.wallets)) {
      const accounts = await this.loadTokenAccounts(addr);
      if (accounts && JSON.stringify(accounts) !== JSON.stringify(w.tokenAccounts ?? [])) {
        w.tokenAccounts = accounts;
        changed = true;
      }
    }
    if (changed) {
      this.store.save();
      this.emitWatch();
    }
  }

  async addWallet(address, name) {
    const existing = this.state.wallets[address];
    this.state.wallets[address] = {
      name,
      addedAt: existing?.addedAt ?? this.now(),
      tokenAccounts: existing?.tokenAccounts ?? [],
      ...(existing?.buySol ? { buySol: existing.buySol } : {}),
      // v4.9.5: adding it again keeps the first-entry rule and the coins it already entered or we bought.
      ...(existing?.firstEntry ? { firstEntry: true } : {}),
      ...(existing?.feSeen ? { feSeen: existing.feSeen } : {}),
      ...(existing?.feBought ? { feBought: existing.feBought } : {}),
      ...(existing?.noPool != null ? { noPool: existing.noPool } : {}), // v4.15.0: its own coin rules
      ...(existing?.maxMcapSol != null ? { maxMcapSol: existing.maxMcapSol } : {}),
      ...(existing?.minMcapSol != null ? { minMcapSol: existing.minMcapSol } : {}),
      ...(existing?.ownExit ? { ownExit: existing.ownExit } : {}), // v4.16.0: its own take-profit
    };
    const accounts = await this.loadTokenAccounts(address);
    if (accounts) this.state.wallets[address].tokenAccounts = accounts;
    this.store.save();
    this.emitWatch();
    return this.state.wallets[address];
  }

  /** Sets (sol > 0) or clears (null/0) a wallet's own buy size. */
  setWalletBuySol(address, sol) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Not copying that wallet');
    const v = sol == null || sol === '' ? 0 : Number(sol);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error('Buy size must be between 0.001 and 100 SOL (0 = use the normal size)');
    if (v > 0 && v < 0.001) throw new Error('Buy size must be at least 0.001 SOL');
    if (v > 0) w.buySol = v;
    else delete w.buySol;
    this.store.save();
    return w.buySol ?? null;
  }

  /**
   * v4.9.6: sets (1-1000) or clears (null, '' or 0) a wallet's own price limit: its buys are skipped only
   * when the price is already more than this % above what it paid. Other wallets keep the normal limit.
   */
  setWalletChasePct(address, pct) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Not copying that wallet');
    const v = pct == null || pct === '' ? 0 : Number(pct);
    if (!Number.isFinite(v) || (v !== 0 && (v < 1 || v > 1000))) throw new Error('Price limit must be between 1 and 1000% (0 = use the normal limit)');
    if (v > 0) w.maxChasePct = Math.round(v * 10) / 10;
    else delete w.maxChasePct;
    this.store.save();
    return w.maxChasePct ?? null;
  }

  /** v4.9.6: the price limit for a wallet's buys: its own, or the normal one from settings. */
  chaseLimitFor(owner) {
    const own = this.state.wallets[owner]?.maxChasePct;
    return own != null ? { pct: own, own: true } : { pct: this.settings().maxChasePct, own: false };
  }

  /**
   * v4.15.0: a wallet's own coin rules. rules.pools: true = copy its pool coins too, false = never, null = the
   * normal setting (nopool). rules.mcap: its own market-cap limit in SOL (1-1000000), null, '' or 0 = the
   * normal one (maxmcap). rules.mcapMin: copy only coins at or above this market cap, null, '' or 0 = no minimum.
   * A rule left out stays as it is. Other wallets keep the normal rules.
   */
  setWalletCoinRules(address, rules = {}) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Not copying that wallet');
    const { pools, mcap, mcapMin } = rules;
    if (pools !== undefined && pools !== null && typeof pools !== 'boolean') throw new Error('Pool coins must be on, off or normal');
    const cap = (x) => {
      const v = x == null || x === '' ? 0 : Number(x);
      if (!Number.isFinite(v) || (v !== 0 && (v < 1 || v > 1_000_000))) throw new Error('Market-cap limit must be between 1 and 1000000 SOL (0 = use the normal limit)');
      return Math.round(v);
    };
    const max = mcap === undefined ? (w.maxMcapSol ?? 0) : cap(mcap);
    const min = mcapMin === undefined ? (w.minMcapSol ?? 0) : cap(mcapMin);
    if (min > 0 && max > 0 && min >= max) throw new Error('The lowest market cap must be below the highest');
    if (pools === null) delete w.noPool;
    else if (pools !== undefined) w.noPool = pools ? 0 : 1;
    if (max > 0) w.maxMcapSol = max;
    else delete w.maxMcapSol;
    if (min > 0) w.minMcapSol = min;
    else delete w.minMcapSol;
    this.store.save();
    return this.coinRulesFor(address);
  }

  /** v4.15.0: the wallet's own coin rules; null = it uses the normal setting. */
  coinRulesFor(owner) {
    const w = this.state.wallets[owner];
    return { pools: w?.noPool == null ? null : !w.noPool, mcap: w?.maxMcapSol ?? null, mcapMin: w?.minMcapSol ?? null };
  }

  /**
   * v4.16.0: a wallet's own take-profit, or null = the normal one. rule.at: at this % up, sell rule.share % of the
   * coin (100 = all of it). The rest is sold when the trader sells or, with rule.trail > 0, once it falls that %
   * from its peak. The stop-loss, the crash exit and copied sells stay as they are.
   */
  setWalletExit(address, rule) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Not copying that wallet');
    if (rule == null) delete w.ownExit;
    else {
      const [at, share, trail] = [rule.at, rule.share ?? 100, rule.trail ?? 0].map((x) => (x === '' || typeof x === 'boolean' ? NaN : Number(x)));
      if (!(at >= 1 && at <= 100_000)) throw new Error('The take-profit must be between 1 and 100000 %');
      if (!(share >= 1 && share <= 100)) throw new Error('The share to sell must be between 1 and 100 %');
      if (!(trail >= 0 && trail <= 99)) throw new Error('The fall from the peak must be between 0 and 99 % (0 = off)');
      w.ownExit = { at, share, trail: share === 100 ? 0 : trail };
    }
    this.store.save();
    return this.exitRuleFor(address);
  }

  /** v4.16.0: the wallet's own take-profit { at, share, trail }, or null = the normal one. */
  exitRuleFor(owner) {
    return this.state.wallets[owner]?.ownExit ?? null;
  }

  /** v4.16.0: the exit settings for one open coin: the normal ones, with its trader's own take-profit if it has one. */
  exitSettings(pos, s = this.settings()) {
    const own = this.exitRuleFor(pos.source);
    if (!own) return s;
    if (own.share >= 100) return { ...s, takeProfitPct: own.at, ladderPct: 0, trailingStopPct: 0 };
    return { ...s, takeProfitPct: 0, ladderPct: own.at, ladderSellPct: own.share, trailingStopPct: pos.ladderDone ? own.trail : 0 };
  }

  removeWallet(address) {
    delete this.state.wallets[address];
    this.store.save();
    this.emitWatch();
  }

  findWallet(query) {
    const q = String(query ?? '').trim();
    if (!q) return null;
    if (this.state.wallets[q]) return q;
    const lower = q.toLowerCase();
    return Object.keys(this.state.wallets).find((a) => this.state.wallets[a].name?.toLowerCase() === lower) ?? null;
  }

  /** How copying one wallet has gone so far, in one mode. */
  walletScore(mode, address) {
    const all = this.state.walletStats[mode];
    if (!all[address]) all[address] = { buys: 0, sells: 0, realizedSol: 0, wins: 0, losses: 0, skipped: 0 };
    return all[address];
  }

  /**
   * How much a copy of this wallet's next buy costs: its own size or the normal one, then
   * (if on) smart size from its scorecard, then the max-per-coin cap.
   */
  buySizeFor(mode, owner) {
    const s = this.settings();
    const custom = Number(this.state.wallets[owner]?.buySol);
    let sol = custom > 0 ? custom : s.buySol;
    const why = [custom > 0 ? 'its own size' : 'normal size'];
    if (Number(s.smartSize ?? 0) > 0) {
      const f = this.smartFactor(mode, owner);
      if (f !== 1) {
        sol *= f;
        why.push(f > 1 ? `×${f} (good scorecard)` : `×${f} (weak scorecard)`);
      }
    }
    if (Number(s.maxCoinSol ?? 0) > 0 && sol > s.maxCoinSol) {
      sol = s.maxCoinSol;
      why.push(`capped at ${s.maxCoinSol} SOL per coin`);
    }
    return { sol: Math.round(sol * 1e6) / 1e6, why: why.join(', ') };
  }

  /** Smart size: 1.5× for wallets that win 60%+ and are up, 0.5× for under 40% or down (after 5+ closed trades). */
  smartFactor(mode, owner) {
    const sc = this.state.walletStats?.[mode]?.[owner];
    const closed = sc ? sc.wins + sc.losses : 0;
    if (closed < 5) return 1;
    const rate = sc.wins / closed;
    if (rate >= 0.6 && sc.realizedSol > 0) return 1.5;
    if (rate < 0.4 || sc.realizedSol < 0) return 0.5;
    return 1;
  }

  /** Copy this wallet's buys again after it was paused for losing. */
  resumeWallet(address) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Wallet not found');
    delete w.paused;
    delete w.pausedAt;
    delete w.pausedWhy;
    delete w.rugAt;
    delete w.rugWhy;
    delete w.feWins; // v4.9.5 first-entry rule: the win count starts again
    for (const m of MODES) if (this.state.walletStats?.[m]?.[address]) this.state.walletStats[m][address].streak = 0;
    this.store.save();
  }

  /**
   * v4.9.5 first-entry rule for one wallet: on = only its first buy of each coin is copied (the rug
   * shield's wash and top-up checks are not used for it, everything else is), a coin bought that way is
   * never bought again, and after firstEntryCap() closed wins it is paused until you resume it.
   * Off = the rug shield checks it like everyone else (the coins already bought stay "never again").
   * Returns whether the rule is on.
   */
  setFirstEntry(address, on) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Wallet not found');
    if (on && !w.firstEntry) {
      w.firstEntry = true;
      delete w.feWins;
    } else if (!on) {
      delete w.firstEntry;
      delete w.feWins;
    }
    this.store.save();
    return !!w.firstEntry;
  }

  /** v4.9.5: after how many closed wins a first-entry wallet is stopped (the setting, 1 or 2). */
  firstEntryCap() {
    return Math.round(Number(this.settings().firstEntryWinCap)) === 1 ? 1 : 2;
  }

  /** v4.9.5: for a wallet with the first-entry rule, notes that it bought `mint`. Returns whether it had bought it before (null = no rule). */
  markFirstEntrySeen(owner, mint) {
    const w = this.state.wallets[owner];
    if (!w?.firstEntry) return null;
    if (w.feSeen?.includes(mint)) return true;
    w.feSeen = [...(w.feSeen ?? []), mint].slice(-FE_KEEP);
    this.store.save();
    return false;
  }

  /**
   * v4.9.5 first-entry rule, before a buy. True when the buy may not be copied: a coin already bought
   * once through the rule (from any trader: recorded as a skip, or for the rule's own wallet just
   * logged), or, for a wallet with the rule, anything but its first buy of the coin. Its repeat buys
   * (every ~55 minutes for wallet6) are only logged, so they don't flood the skip list. A first entry
   * gets ev.firstEntry = true.
   */
  firstEntryBlocks(mode, owner, ev, signature, seenBefore) {
    const w = this.state.wallets[owner];
    const name = this.walletName(owner);
    const from = Object.values(this.state.wallets).find((x) => x.feBought?.includes(ev.mint));
    if (from && !(from === w && w.firstEntry)) {
      this.log.info(`Not copying ${name}'s buy of ${ev.mint}: bought once from ${from.name} (first-entry rule)`);
      this.recordSkip(mode, owner, ev, signature, `🥇 first-entry rule: this coin was bought once from ${from.name} and is never bought again`, 'first-entry-done');
      return true;
    }
    if (!w?.firstEntry) return false;
    if (seenBefore) {
      this.log.info(`${name} bought ${ev.mint} again: not copied (first-entry rule)`);
      return true;
    }
    if (ev.traderRead === null) {
      this.log.warn(`Not copying ${name}'s buy of ${ev.mint}: its transaction couldn't be read (first-entry rule)`);
      this.recordSkip(mode, owner, ev, signature, `🥇 first-entry rule: I couldn't read ${name}'s buy, so I can't tell whether it is its first entry`, 'first-entry-unreadable');
      return true;
    }
    if (ev.traderRead && ev.traderRead.traderPre > 0n) {
      this.log.info(`${name} already held ${ev.mint} before this buy (its first buy was before the bot saw it): not copied (first-entry rule)`);
      return true;
    }
    ev.firstEntry = true;
    return false;
  }

  /**
   * v4.9.5 "already up" rule: per mode, each coin we bought: the price of our first buy (SOL per raw
   * unit) and the best price seen since, as a multiple of it (`best`, 1 = no rise).
   */
  firstBuys(mode) {
    if (!this.state.firstBuys || typeof this.state.firstBuys !== 'object') this.state.firstBuys = {};
    return (this.state.firstBuys[mode] ??= {});
  }

  /** v4.9.5: remembers our first buy of a coin. A later buy keeps the first one as the reference. */
  noteFirstBuy(mode, mint, price) {
    if (!(price > 0)) return;
    const list = this.firstBuys(mode);
    if (list[mint]) return this.notePrice(mode, mint, price);
    list[mint] = { p: price, at: this.now(), best: 1 };
    const mints = Object.keys(list);
    if (mints.length > FIRST_BUYS_KEEP) for (const old of mints.sort((a, b) => list[a].at - list[b].at).slice(0, mints.length - FIRST_BUYS_KEEP)) delete list[old];
    this.store.save();
  }

  /** v4.9.5: a price seen for a coin we bought before (its value, our sale, a quote): keeps the best. */
  notePrice(mode, mint, price) {
    const r = this.firstBuys(mode)[mint];
    if (!r || !(price > 0) || !(price / r.p > r.best)) return;
    r.best = price / r.p;
    r.bestAt = this.now();
    this.store.save();
  }

  /** v4.9.5: why a coin may not be bought a second time (it was the setting's % above our first buy), or null. */
  alreadyUp(mode, mint) {
    const limit = Number(this.settings().rebuyMaxRisePct ?? 0);
    const r = this.firstBuys(mode)[mint];
    if (!(limit > 0) || !r || r.best < 1 + limit / 100 - 1e-9) return null;
    return `📈 already up: this coin was +${Math.round((r.best - 1) * 100)}% above our first buy (your limit is +${limit}%), so I don't buy it a second time`;
  }

  /** v4.9.5: a line for the app's chat (newest last, at most 50 kept). */
  addNotice(kind, text) {
    if (!Array.isArray(this.state.notices)) this.state.notices = [];
    this.state.notices.push({ t: this.now(), kind, text });
    if (this.state.notices.length > 50) this.state.notices.splice(0, this.state.notices.length - 50);
  }

  /** Gives a copied wallet a new name (its results, size and pause stay). Returns the new name. */
  renameWallet(address, name) {
    const w = this.state.wallets[address];
    if (!w) throw new Error('Wallet not found');
    const clean = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!clean) throw new Error('Type a name.');
    const clash = this.findWallet(clean);
    if (clash && clash !== address) throw new Error(`The name "${clean}" is already used by another wallet.`);
    w.name = clean;
    this.store.save();
    return clean;
  }

  walletName(address) {
    return this.state.wallets[address]?.name ?? short(address);
  }

  // ---------------------------------------------------------------- incoming trades

  markSeen(signature, owner) {
    const key = `${signature}:${owner}`;
    if (this.seen.has(key)) return true;
    this.seen.set(key, this.now());
    if (this.seen.size > 5000) {
      let i = 0;
      for (const k of this.seen.keys()) {
        this.seen.delete(k);
        if (++i >= 1000) break;
      }
    }
    return false;
  }

  /** From 'logs' mode: we only know the signature, so fetch the transaction first. */
  async onSignature(signature, owner, receivedAt = this.now(), hint = null) {
    if (!owner || !this.state.wallets[owner]) return;
    if (this.markSeen(signature, owner)) return;
    const key = `${signature}:${owner}`;
    const early = hint ? this.askEarly(owner, hint) : null; // v4.10.0: at the same time as the read below
    if (early) this.early.set(key, early);
    try {
      await this.readAndCopy(signature, owner, receivedAt);
    } finally {
      this.early.delete(key);
    }
  }

  async readAndCopy(signature, owner, receivedAt) {
    const askedAt = Date.now();
    const tx = await this.rpc.waitForTransaction(signature);
    if (!tx) {
      this.log.warn(`Gave up loading transaction ${signature}`);
      // A real reading error (not just a transaction that never got confirmed) is reported once
      // a day, so a problem can never silently stop all copying.
      if (this.rpc.lastReadErrorAt >= askedAt) {
        const why = ` (${esc(String(this.rpc.lastReadError).slice(0, 160))})`;
        await this.notifyOnce('readfail', `⚠️ <b>${esc(this.walletName(owner))}</b> did something on the blockchain, but I couldn't read it${why}. If you see this often, copies may be missed.`).catch(() => {});
      }
      return;
    }
    await this.processTx(tx, signature, [owner], receivedAt);
  }

  /**
   * v4.10.0 copy speed: the feed already named the coin (src/hint.js), so everything a copy asks other
   * services is asked now, while the transaction is still being read. It decides nothing: doBuy() makes the
   * same checks on the confirmed transaction and only takes the good answers from here. A refusal or a
   * missing answer from this early doesn't count (a coin seconds old may not be readable yet): doBuy() asks
   * again. The checks below just avoid asking for a buy that would be refused anyway. Practice only: a live order is made for a wallet.
   */
  askEarly(owner, hint) {
    try {
      const mode = this.mode;
      const w = this.state.wallets[owner];
      if (mode !== 'practice' || hint?.side !== 'buy' || this.emergencyStop() || this.state.paused || w?.paused || this.blockedReason || this.saveBlockReason()) return null;
      const { mint } = hint;
      const s = this.settings();
      const book = this.book(mode);
      if (book[mint] || this.inFlight.has(`${mode}:${mint}`) || w?.feSeen?.includes(mint) || this.alreadyUp(mode, mint)) return null;
      if (Object.keys(book).length >= s.maxOpenPositions || coinTypeBlock(mint, s)) return null;
      const paidSol = Number(hint.sol) / LAMPORTS_PER_SOL;
      const price = paidSol / Number(hint.tokens);
      if (paidSol < s.minTraderBuySol) return null;
      if (launchpadOf(mint) && marketCapBlock(marketCapSol(price, LAUNCHPAD_SUPPLY_RAW), s)) return null;
      const daily = this.daily();
      const buySol = Math.min(this.buySizeFor(mode, owner).sol, this.hardLimits.maxBuySol, this.hardLimits.maxCoinSol);
      if (s.dailyLossLimitSol > 0 && -daily.pnl[mode] >= s.dailyLossLimitSol) return null;
      if (daily.spent[mode] + buySol > Math.min(s.dailyLimitSol, this.hardLimits.maxDailySol)) return null;
      const lamports = BigInt(Math.round(buySol * LAMPORTS_PER_SOL));
      const estTokens = BigInt(Math.floor((buySol / price) * 1.25)); // as in doBuy
      const safety = Number(s.safetyChecks ?? 1) !== 0;
      const rug = Number(s.rugGuard ?? 1) !== 0 && Number(s.rugcheck ?? 0) !== 0 && this.rugcheck;
      const early = {
        mint,
        lamports,
        estTokens,
        askedAt: this.now(),
        order: this.jupiter.order({ inputMint: SOL_MINT, outputMint: mint, amount: lamports }),
        info: this.rpc.getTokenInfo(mint).catch(() => null),
        risk: safety ? this.tokenRisk(mint) : null,
        sellBack: safety && estTokens > 0n ? this.sellBackQuote(mint, estTokens) : null,
        rugCheck: rug ? this.rugcheck.summary(mint).catch(() => null) : null,
      };
      for (const p of [early.order, early.risk, early.sellBack]) p?.catch(() => {}); // they may never be used
      return early;
    } catch (e) {
      this.log.warn(`Could not ask early: ${e.message}`);
      return null;
    }
  }

  /** The early answers for this buy, once; null unless they are for the same coin and the same amount. */
  takeEarly(mode, owner, signature, mint, lamports) {
    const key = `${signature}:${owner}`;
    const e = this.early.get(key);
    this.early.delete(key);
    return e && mode === 'practice' && e.mint === mint && e.lamports === lamports ? e : null;
  }

  /** From 'transaction' mode: the full transaction arrived with the notification. */
  async onTransaction(tx, signature, receivedAt = this.now()) {
    const owners = Object.keys(this.state.wallets).filter((o) => !this.markSeen(signature, o));
    await this.processTx(tx, signature, owners, receivedAt);
  }

  async processTx(tx, signature, owners, receivedAt) {
    for (const owner of owners) {
      let events = [];
      try {
        events = detectSwaps(tx, owner, { solPriceUsd: this.solPriceUsd });
      } catch (e) {
        this.log.error(`Could not read ${signature}: ${e.message}`);
      }
      this.counters.txSeen++;
      this.counters.tradesSeen += events.length;
      this.walletActivity[owner] = this.now();
      // Step 4c: when the trader's trade happened. The trade can't be later than when it reached us, so
      // that is an upper bound; a valid on-chain block time (whole seconds) earlier than it is used instead.
      // A missing, invalid or future block time (bogus, or this computer's clock behind) leaves the
      // arrival time: the age is then measured from arrival, never from a time after it.
      const bt = typeof tx?.blockTime === 'number' ? tx.blockTime : NaN;
      const tradeAt = Number.isFinite(bt) && bt > 0 ? Math.min(bt * 1000, receivedAt) : receivedAt;
      // Trader Intelligence (information only) records the trader's own swap. It can't change the copy.
      if (events.length) this.emitSafe('traderSwap', { owner, signature, tx, events, tradeAt, receivedAt });
      for (const ev of events) {
        ev.tradeAt = tradeAt;
        // v4.9.0 rug shield: what the trader's own buy transaction shows (wash trade, its bag before, the pool).
        // null = it couldn't be read (the rug checks then refuse the copy); never set = no transaction (tests).
        if (ev.side === 'buy') {
          try {
            ev.traderRead = readTraderBuy(tx, owner, ev.mint);
            // v4.9.8 maxrise5: what the 5-minute check needs from their transaction.
            ev.blockTime = tx?.blockTime ?? null;
            if (ev.traderRead?.pool) ev.traderRead.pool.curve = usesCurve(tx, ev.traderRead.pool.owner);
          } catch {
            ev.traderRead = null;
          }
        }
        this.log.info(`${this.walletName(owner)} ${ev.side} ${ev.mint} (${signature.slice(0, 10)}…)`);
        try {
          if (ev.side === 'buy') await this.copyBuy(owner, ev, signature, receivedAt);
          else await this.copySell(owner, ev, signature);
        } catch (e) {
          this.log.error(`copy ${ev.side} failed: ${e.stack || e.message}`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- buying

  async copyBuy(owner, ev, signature, receivedAt) {
    if (liveLocked(this.mode)) return this.refuseLive('buy', ev.mint); // R1.3 live lock
    return this.copyBuyAs(this.mode, owner, ev, signature, receivedAt);
  }

  /**
   * The copy-buy decision for one mode. The bot only ever calls it through copyBuy (the current
   * mode); tests call it with 'live' and recording stand-ins while the bot stays in practice.
   */
  async copyBuyAs(mode, owner, ev, signature, receivedAt) {
    // A wallet can have its own buy size (e.g. more on your best trader); otherwise the global one.
    const base = this.settings();
    const s = { ...base, buySol: this.buySizeFor(mode, owner).sol, maxChasePct: this.chaseLimitFor(owner).pct }; // v4.9.6: and its own price limit
    const own = this.coinRulesFor(owner); // v4.15.0: and its own coin rules
    if (own.pools != null) s.noPool = own.pools ? 0 : 1;
    if (own.mcap != null) s.maxMcapSol = own.mcap;
    s.minMcapSol = own.mcapMin ?? 0;
    const book = this.book(mode);
    const who = esc(this.walletName(owner));
    const key = `${mode}:${ev.mint}`;

    this.noteTraderBuy(owner, ev);
    const feSeenBefore = this.markFirstEntrySeen(owner, ev.mint); // v4.9.5: noted even while paused
    if (this.emergencyStop()) return this.log.info('Emergency stop: not copying buys');
    if (this.state.paused) return this.log.info('Paused: not copying buys');
    if (this.state.wallets[owner]?.paused) return this.log.info(`${this.walletName(owner)} is paused (${PAUSE_WHY[this.state.wallets[owner].pausedWhy] ?? PAUSE_WHY.losses}): not copying their buys`);
    // Another copy of Alex Bot is running (same Telegram bot): don't buy everything twice.
    if (this.blockedReason) return this.log.warn(`Not copying buys: ${this.blockedReason}`);
    // R2: no new buys while saving fails (sells and exits continue), or after another program changed
    // state.json (all trading stopped).
    const saveBlock = this.saveBlockReason();
    if (saveBlock) return this.log.warn(`Not copying buys: ${saveBlock}`);
    if (book[ev.mint] || this.inFlight.has(key)) return this.log.info('Already holding this token, not buying again');
    // v4.9.5 first-entry rule: only a wallet's first buy of a coin, and a coin bought that way never again.
    if (this.firstEntryBlocks(mode, owner, ev, signature, feSeenBefore)) return;
    // v4.9.5 "already up" rule, for every trader: not a second time once the coin ran up from our first buy.
    const up = this.alreadyUp(mode, ev.mint);
    if (up) return this.skipBuy(mode, owner, ev, signature, up, { kind: 'already-up' });
    // Step 4c: too late to copy (checked again just before buying, in doBuy).
    if (await this.copyTooLate(mode, owner, ev, receivedAt, signature)) return;
    // Step 4b: a buy paid in dollars needs a fresh SOL price (its size in SOL depends on it).
    if (ev.usdChange < -USD_PAID_MIN && !this.solPriceFresh()) {
      const why = this.solPriceUsd == null || this.solPriceAt == null ? 'I have no SOL price yet' : `my SOL price is ${Math.round((this.now() - this.solPriceAt) / 60_000)} minutes old`;
      this.log.warn(`Not copying ${this.walletName(owner)}'s dollar-paid buy of ${ev.mint}: ${why}`);
      this.recordSkip(mode, owner, ev, signature, `they paid in dollars and ${why}, so I can't tell how big their buy was in SOL`, 'stale-price');
      return this.notifyOnce(
        `usdprice:${mode}:${Math.floor(this.now() / 3_600_000)}`,
        `⏭ Skipped a buy by <b>${who}</b>: they paid in dollars and ${why}, so I can't tell how big their buy was in SOL. Buys paid in SOL are still copied, and sells are always copied. I won't repeat this for an hour.`,
      );
    }
    if (ev.sizeSol != null && ev.sizeSol < s.minTraderBuySol) {
      return this.log.info(`Trader buy of ${fmtSol(ev.sizeSol)} SOL is below the ${s.minTraderBuySol} SOL minimum`);
    }
    // v4.9.8 entry rules (off by default): the coin's type, and its market cap at the trader's price. A
    // pump.fun or letsbonk coin's supply is known, so neither needs a read; another coin's is read in doBuy.
    const typeBlock = coinTypeBlock(ev.mint, s);
    if (typeBlock) return this.skipBuy(mode, owner, ev, signature, typeBlock, { kind: 'coin-type' });
    // v4.14.0: a coin that already trades in a pool (off its launch curve).
    const inPool = poolBlock(ev.traderRead, s);
    if (inPool) return this.skipBuy(mode, owner, ev, signature, inPool, { kind: 'pool-coin' });
    if (launchpadOf(ev.mint)) {
      const paid = ev.sizeSol > 0 && ev.amount > 0n ? ev.sizeSol / Number(ev.amount) : null;
      const capBlock = marketCapBlock(marketCapSol(paid, LAUNCHPAD_SUPPLY_RAW), s);
      if (capBlock) return this.skipBuy(mode, owner, ev, signature, capBlock, { kind: 'market-cap' });
    } else if (s.minMcapSol > 0) return this.skipBuy(mode, owner, ev, signature, `market cap: unknown for this coin, and you copy only ${this.walletName(owner)}'s coins from ${s.minMcapSol} SOL up`, { kind: 'market-cap' });
    // Step 1: the hard limits win over every setting (per buy and per coin: the bot buys a coin once).
    const hl = this.hardLimits;
    const buyCap = Math.min(hl.maxBuySol, hl.maxCoinSol);
    const capped = s.buySol > buyCap;
    if (capped) s.buySol = buyCap;
    const dailyHard = s.dailyLimitSol > hl.maxDailySol;
    if (dailyHard) s.dailyLimitSol = hl.maxDailySol;

    // ---- The claim. From here to inFlight.set there is no await, so two buys at the same moment can't
    // both pass the checks (same coin twice, or together over the daily or position limits). Buys still
    // running count with their own reserved SOL, not this buy's size.
    if (book[ev.mint] || this.inFlight.has(key)) return this.log.info('Already holding this token, not buying again');
    const pending = [...this.reservedBuys].filter(([k]) => k.startsWith(`${mode}:`) && !book[k.slice(mode.length + 1)]);
    const reservedSol = pending.reduce((sum, [, sol]) => sum + sol, 0);
    if (Object.keys(book).length + pending.length >= s.maxOpenPositions) {
      // Said at most once every 3 hours: a busy trader would otherwise trigger this on every buy.
      this.recordSkip(mode, owner, ev, signature, `the bot already has ${s.maxOpenPositions} open positions (your max)`, 'max-positions');
      return this.notifyOnce(
        `maxpos:${mode}:${Math.floor(this.now() / (3 * 3_600_000))}`,
        `⏭ Skipped a buy by <b>${who}</b>: the bot already has ${s.maxOpenPositions} open positions (your max). New buys are skipped until one is sold. I won't repeat this for 3 hours.\nChange it with <code>/set maxpos 10</code>`,
      );
    }
    // v4.9.0 rug shield: at most N coins and M SOL open from one trader (counting its buys still running).
    const ownerPending = pending.filter(([k]) => this.reservedOwner.get(k) === owner).map(([, sol]) => ({ source: owner, costSol: sol }));
    const exposure = exposureBlock([...Object.values(book), ...ownerPending], owner, s.buySol, s);
    if (exposure) {
      this.recordSkip(mode, owner, ev, signature, `rug shield: ${exposure}`, 'rug-exposure');
      return this.notifyOnce(
        `rugexp:${mode}:${owner}:${Math.floor(this.now() / 3_600_000)}`,
        `⏭ Skipped a buy by <b>${who}</b>: 🧯 rug shield: ${esc(exposure)}. One trader can't fill your book, so one rug can't take everything. I won't repeat this for an hour.\nChange it with <code>/set tradermax 5</code> or <code>/set tradersol 2</code>`,
      );
    }
    const daily = this.daily();
    if (s.dailyLossLimitSol > 0 && -daily.pnl[mode] >= s.dailyLossLimitSol - 1e-9) {
      this.recordSkip(mode, owner, ev, signature, `daily loss limit reached: today's closed trades lost ${fmtSol(-daily.pnl[mode])} SOL (your limit is ${fmtSol(s.dailyLossLimitSol)})`, 'daily-loss');
      return this.notifyOnce(
        `lossstop:${mode}`,
        `🛑 <b>Daily loss limit reached</b> · ${modeLabel(mode)}\nToday's closed trades lost ${fmtSol(-daily.pnl[mode])} SOL (your limit is ${fmtSol(s.dailyLossLimitSol)}), so I won't copy new buys until tomorrow. Sells are still copied.\nChange it with <code>/set maxloss 1</code>`,
      );
    }
    if (daily.spent[mode] + reservedSol + s.buySol > s.dailyLimitSol + 1e-9) {
      this.recordSkip(
        mode,
        owner,
        ev,
        signature,
        `daily ${dailyHard ? 'hard limit (HARD_MAX_DAILY)' : 'limit'} reached: spent ${fmtSol(daily.spent[mode])} SOL today${reservedSol > 0 ? ` plus ${fmtSol(reservedSol)} SOL in buys still running` : ''}, and this buy of ${fmtSol(s.buySol)} SOL would go over ${fmtSol(s.dailyLimitSol)} SOL`,
        'daily-limit',
      );
      return this.notifyOnce(
        `daily:${mode}`,
        `🛑 Daily limit reached: the bot has spent ${fmtSol(daily.spent[mode])} of ${fmtSol(s.dailyLimitSol)} SOL today, so it won't copy more buys until tomorrow. Sells are still copied.\n${dailyHard ? 'This is the hard limit per day (HARD_MAX_DAILY in the .env file); it can only be changed there.' : 'Change it with <code>/set daily 2</code>'}`,
      );
    }
    if (mode === 'live') {
      if (!this.keypair) return this.notifyOnce('nokey', '⚠️ No bot wallet loaded, cannot trade live.');
      if (this.solBalance != null && Number(this.solBalance) / LAMPORTS_PER_SOL - s.buySol < s.solReserve) {
        return this.notifyOnce(
          'lowbalance',
          `⚠️ Not enough SOL to copy buys. The bot wallet has ${fmtSol(Number(this.solBalance) / LAMPORTS_PER_SOL)} SOL and keeps ${s.solReserve} SOL for fees.\nSend SOL to <code>${this.keypair.address}</code>`,
        );
      }
    }
    if (capped) {
      this.log.warn(`Buy size above the hard limit; buying ${buyCap} SOL`);
      // Not awaited: the claim below must follow the checks above without a pause.
      this.notifyOnce(
        `hardbuy:${mode}:${Math.floor(this.now() / 3_600_000)}`,
        `🧱 Your buy size is above the hard limit of ${fmtSol(buyCap)} SOL per buy, so I buy ${fmtSol(buyCap)} SOL. The hard limits are set only in the .env file (HARD_MAX_BUY, HARD_MAX_COIN). I won't repeat this for an hour.`,
      ).catch(() => {});
    }
    this.reservedBuys.set(key, s.buySol);
    this.reservedOwner.set(key, owner);
    const run = this.doBuy(mode, owner, ev, signature, receivedAt, s);
    this.inFlight.set(key, run);
    try {
      await run;
    } finally {
      this.inFlight.delete(key);
      this.reservedBuys.delete(key);
      this.reservedOwner.delete(key);
    }
  }

  /**
   * Step 4c: true (after logging, and telling Alex at most once an hour) when the trader's trade is older
   * than MAX_COPY_AGE_MS right now. The age counts from ev.tradeAt (set by processTx: the block time,
   * never later than arrival) or, for a direct call without it, from when the buy was received.
   */
  async copyTooLate(mode, owner, ev, receivedAt, signature) {
    const from = Number.isFinite(ev.tradeAt) ? ev.tradeAt : Number.isFinite(receivedAt) ? receivedAt : this.now();
    const ageMs = this.now() - from;
    if (ageMs <= MAX_COPY_AGE_MS) return false;
    const who = esc(this.walletName(owner));
    this.log.warn(`Not copying ${this.walletName(owner)}'s buy of ${ev.mint}: their trade is ${Math.round(ageMs / 1000)} s old (limit ${MAX_COPY_AGE_MS / 1000} s)`);
    this.recordSkip(mode, owner, ev, signature, `too late to copy: their trade was ${Math.round(ageMs / 1000)} s old (I only copy buys up to ${MAX_COPY_AGE_MS / 1000} s old)`, 'too-late');
    await this.notifyOnce(
      `late:${mode}:${Math.floor(this.now() / 3_600_000)}`,
      `⏭ Skipped a buy by <b>${who}</b>: their trade was ${Math.round(ageMs / 1000)} s old when I could copy it (I only copy buys up to ${MAX_COPY_AGE_MS / 1000} s old, because a late copy buys at a different price). Sells are always copied. I won't repeat this for an hour.\nIf this happens on every buy, check that this computer's clock is right.`,
    );
    return true;
  }

  async doBuy(mode, owner, ev, signature, receivedAt, s) {
    if (liveLocked(mode)) return this.refuseLive('buy', ev.mint); // R1.3 live lock: before any side effect
    const who = esc(this.walletName(owner));
    const lamports = BigInt(Math.round(s.buySol * LAMPORTS_PER_SOL));
    const early = this.takeEarly(mode, owner, signature, ev.mint, lamports); // v4.10.0: asked when the feed named the coin
    const infoPromise = early ? early.info.then((i) => i ?? this.rpc.getTokenInfo(ev.mint, { again: true })).catch(() => null) : this.rpc.getTokenInfo(ev.mint).catch(() => null);
    const safety = Number(s.safetyChecks ?? 1) !== 0;

    // Everything that can run at the same time does: the price/order, the token's permissions,
    // and (when we can estimate how many tokens we'd get) a "can we sell it back?" quote.
    const traderPrice = ev.sizeSol > 0 && ev.amount > 0n ? ev.sizeSol / Number(ev.amount) : null; // SOL per raw unit
    // v4.9.7: 25% more than their price gives, so the early sell-back quote also covers a copy up to 20% cheaper
    // than the trader paid. Before, any copy cheaper than them (47 of 131 practice buys) waited for a second
    // quote; now only one more than 20% cheaper does (5 of 131). More tokens only make the check stricter.
    const estTokens = early?.sellBack ? early.estTokens : traderPrice ? BigInt(Math.floor((s.buySol / traderPrice) * 1.25)) : 0n;
    const riskP = safety ? (early?.risk ? early.risk.then((r) => (r.verdict === 'passed' ? r : this.tokenRisk(ev.mint)), () => this.tokenRisk(ev.mint)) : this.tokenRisk(ev.mint)) : Promise.resolve(null);
    // v4.9.0 rug shield: RugCheck is asked at once (in parallel); its answer is waited for below, at most ~2.5 s.
    const rugOn = Number(s.rugGuard ?? 1) !== 0;
    const rugCheckP = rugOn && Number(s.rugcheck ?? 0) !== 0 && this.rugcheck ? (early?.rugCheck ? early.rugCheck.then((r) => r ?? this.rugcheck.summary(ev.mint, { again: true })) : this.rugcheck.summary(ev.mint)).catch(() => null) : null;
    let sellBackP = safety && early?.sellBack ? early.sellBack.then((b) => (b?.ok ? b : this.sellBackQuote(ev.mint, estTokens))) : safety && estTokens > 0n ? this.sellBackQuote(ev.mint, estTokens) : null;
    sellBackP?.catch(() => {}); // it may never be awaited (an early skip): never an unhandled rejection

    // v4.9.8 maxmcap: the supply of a coin from another launchpad, read in parallel (only when the rule is on).
    const supplyP = Number(s.maxMcapSol ?? 0) > 0 && !launchpadOf(ev.mint) ? this.tokenSupply(ev.mint) : null;
    // v4.9.8 maxrise5: asked at once, next to the quote; at most 1 s, and it never fails (null = unknown).
    const riseP = Number(s.maxRise5Pct ?? 0) > 0 ? this.priceRise5(ev) : null;

    let order;
    const getOrder = () =>
      this.jupiter.order({
        inputMint: SOL_MINT,
        outputMint: ev.mint,
        amount: lamports,
        ...(mode === 'live' ? { taker: this.keypair.address, slippageBps: s.slippageBps || undefined } : {}),
      });
    // v4.10.0: the price asked when the feed named the coin, unless it failed or is too old by now.
    const earlyOrder = early ? await early.order.catch(() => null) : null;
    try {
      try {
        order = earlyOrder?.outAmount != null && this.now() - early.askedAt <= EARLY_QUOTE_MAX_MS ? earlyOrder : await getOrder();
      } catch (e) {
        // Jupiter busy (429/5xx) or a network blip: one quick retry, still well within the trader's window.
        if (!e.retryable) throw e;
        await sleep(250);
        order = await getOrder();
      }
      if (order.outAmount == null || String(order.outAmount) === '0') throw new Error(order.errorMessage || 'Jupiter has no price for this token');
      if (mode === 'live' && !order.transaction) throw orderError(order);
    } catch (e) {
      await this.notify(`❌ Couldn't copy <b>${who}</b>'s buy of <code>${ev.mint}</code>\nReason: ${esc(e.message)}`);
      return;
    }
    const outAmount = BigInt(order.outAmount);
    const ourPrice = s.buySol / Number(outAmount);
    const pricedAt = this.now(); // v4.9.7: when our price was fixed (the quote)

    // 0. v4.9.5 "already up" rule: the price quoted now counts too (the coin may have run while we were out).
    if (this.firstBuys(mode)[ev.mint]) {
      this.notePrice(mode, ev.mint, ourPrice);
      const up = this.alreadyUp(mode, ev.mint);
      if (up) return this.skipBuy(mode, owner, ev, signature, up, { kind: 'already-up' });
    }

    // 1. Don't chase: if the price ran away since the trader bought, the profit is gone.
    const gap = traderPrice ? ourPrice / traderPrice - 1 : null;
    if (s.maxChasePct > 0 && gap != null && gap > s.maxChasePct / 100) {
      const limit = this.chaseLimitFor(owner).own ? `your limit for ${this.walletName(owner)} is` : 'your limit is';
      return this.skipBuy(mode, owner, ev, signature, `the price is already ${pct(gap)} higher than what they paid (${limit} +${s.maxChasePct}%)`, { gap });
    }
    // 1a. v4.9.8 falling price (off by default): a price already well below what the trader paid means it is
    // falling. In the replays of 21 Dec, copies bought below the trader's price lost.
    const maxDip = Number(s.maxDipPct ?? 0);
    if (maxDip > 0 && gap != null && gap < -maxDip / 100) {
      return this.skipBuy(mode, owner, ev, signature, `the price already fell ${(-gap * 100).toFixed(1)}% below what they paid (your limit is −${maxDip}%)`, { gap, kind: 'price-falling' });
    }
    // 1a'. v4.9.8 market cap of a coin from another launchpad. An unknown supply doesn't block the copy.
    if (supplyP) {
      const capBlock = marketCapBlock(marketCapSol(traderPrice, await supplyP), s);
      if (capBlock) return this.skipBuy(mode, owner, ev, signature, capBlock, { gap, kind: 'market-cap' });
    }
    // 1a''. v4.9.8 price spike: the coin had already jumped before the trader bought. Unknown doesn't block.
    if (riseP) {
      const rise = await riseP;
      ev.rise5 = rise == null ? 'unknown' : Math.round(rise * 1000) / 10; // kept with the buy or the skip
      const spike = riseBlock(rise, s);
      if (spike) return this.skipBuy(mode, owner, ev, signature, spike, { gap, kind: 'price-spike' });
    }
    // 1b. v4.9.0 rug shield: the trader's own buy (wash trade, a top-up on a big bag, a thin pool), then RugCheck.
    let rugRecord = null;
    if (rugOn) {
      if (ev.traderRead !== undefined) {
        // v4.9.5: a first entry under the first-entry rule is not judged by the wash and top-up checks
        // (every buy of wallet6 is staged); the pool checks, RugCheck and everything after still apply.
        const rs = ev.firstEntry ? { ...s, washMaxPct: 0, bagMaxX: 0, bagMaxSupplyPct: 0 } : s;
        const supply = Number(rs.bagMaxSupplyPct ?? 0) > 0 ? await this.tokenSupply(ev.mint) : null;
        const v = judgeTraderBuy(ev.traderRead, { buySol: s.buySol, supply, s: rs });
        if (v.verdict !== 'passed') return this.skipBuy(mode, owner, ev, signature, `🧯 rug shield: ${VERDICT_LABEL[v.verdict]}: ${v.reason}`, { kind: `rug-${v.kind ?? 'review'}`, rug: { verdict: v.verdict, checks: v.checks } });
        rugRecord = { verdict: 'passed', checks: v.checks };
      } else rugRecord = { verdict: 'passed', checks: { trade: 'not available' } };
      if (ev.firstEntry) rugRecord.checks.rule = 'first entry: the wash and top-up checks are not used for this wallet';
      if (rugCheckP) {
        const rc = judgeRugCheck(await rugCheckP);
        if (rc.verdict === 'blocked') return this.skipBuy(mode, owner, ev, signature, `🧯 rug shield: BLOCKED: ${rc.reason}`, { kind: 'rug-rugcheck', rug: { verdict: 'blocked', checks: { ...rugRecord.checks, ...rc.checks } } });
        rugRecord.checks = { ...rugRecord.checks, ...rc.checks };
      }
    }
    // 2. Scam filter (Step 2, fails closed): who controls the token, and can we get out again? Only
    // PASSED is copied; BLOCKED and NEEDS REVIEW are refused with their reason.
    let safetyRecord;
    if (safety) {
      const token = await riskP;
      if (token.verdict !== 'passed') return this.skipBuy(mode, owner, ev, signature, `scam filter: ${VERDICT_LABEL[token.verdict]}: ${token.reason}`, { safety: { verdict: token.verdict, checks: token.checks } });
      // The early quote is only good for at least the amount we'd really get (a smaller amount hides the
      // price impact in a thin pool: review H1); otherwise quote again for exactly what we'd buy.
      if (!sellBackP || estTokens < outAmount) sellBackP = this.sellBackQuote(ev.mint, outAmount);
      const back = await sellBackP;
      const worth = back?.ok ? Number(back.tokens) * ourPrice * LAMPORTS_PER_SOL : 0; // what those tokens cost us, in lamports
      const sell = judgeSellBack(back, worth);
      const checks = { ...token.checks, ...sell.checks };
      if (sell.verdict !== 'passed') return this.skipBuy(mode, owner, ev, signature, `scam filter: ${VERDICT_LABEL[sell.verdict]}: ${sell.reason}`, { safety: { verdict: sell.verdict, checks } });
      safetyRecord = { verdict: 'passed', checks, at: this.now() };
    } else safetyRecord = { verdict: 'off', reason: 'scam filter off (your setting)', at: this.now() };
    if (rugRecord) safetyRecord.rug = rugRecord;

    // Step 4c, second check: the quote and the safety checks above take time; the age counts up to the buy itself.
    // 4e: a stop that started while this buy was being prepared drops it before anything is bought.
    if (this.emergencyStop()) return this.log.info(`Emergency stop: dropped the buy of ${ev.mint} before it started`);
    if (await this.copyTooLate(mode, owner, ev, receivedAt, signature)) return;
    const decidedAt = this.now(); // v4.9.7: every check passed, the buy goes out

    let result;
    try {
      result =
        mode === 'live'
          ? await this.liveSwap(SOL_MINT, ev.mint, lamports, { attempts: 2, since: receivedAt, maxAgeMs: 6000, firstOrder: order })
          : { signature: null, inAmount: BigInt(order.inAmount ?? lamports), outAmount };
    } catch (e) {
      result = mode === 'live' && e.unknownOutcome ? await this.recoverUnknownBuy(ev.mint, lamports) : null;
      if (!result) {
        await this.notify(`❌ Couldn't copy <b>${who}</b>'s buy of <code>${ev.mint}</code>\nReason: ${esc(e.message)}`);
        return;
      }
      this.log.warn(`Buy of ${ev.mint} had an unclear result but the tokens arrived; tracking it`);
    }

    const info = await Promise.race([infoPromise, sleep(1500).then(() => null)]);
    const costSol = Number(result.inAmount) / LAMPORTS_PER_SOL;
    const lagSec = Math.max(0, (this.now() - receivedAt) / 1000);
    const pos = buildPosition({ mode, ev, result, info, owner, signature, now: this.now(), gap, traderPrice, wallet: mode === 'live' ? (this.keypair?.address ?? null) : null });
    if (ev.rise5 !== undefined) pos.rise5 = ev.rise5; // v4.9.8 maxrise5
    pos.safety = safetyRecord; // Step 2: why this coin was copied (every check's result, or "filter off")
    const feWallet = ev.firstEntry ? this.state.wallets[owner] : null;
    if (feWallet) {
      // v4.9.5 first-entry rule: this coin is never bought again, from anyone.
      pos.firstEntry = true;
      feWallet.feBought = [...(feWallet.feBought ?? []), ev.mint].slice(-FE_KEEP);
    }
    this.book(mode)[ev.mint] = pos;
    this.noteFirstBuy(mode, ev.mint, costSol / Number(result.outAmount)); // v4.9.5 "already up" rule
    this.daily().spent[mode] += costSol;
    this.state.stats[mode].buys++;
    this.walletScore(mode, owner).buys++;
    this.pushHistory({ mode, side: 'buy', mint: ev.mint, symbol: pos.symbol, sol: costSol, source: owner, sig: result.signature, traderSig: signature, lagSec: Math.round(lagSec * 10) / 10, priceSec: Number.isFinite(receivedAt) ? Math.round(Math.max(0, pricedAt - receivedAt) / 100) / 10 : null, decideSec: Number.isFinite(receivedAt) ? Math.round(Math.max(0, decidedAt - receivedAt) / 100) / 10 : null, decideMs: Number.isFinite(receivedAt) ? Math.max(0, decidedAt - receivedAt) : null, early: !!early, gapPct: pos.entryGapPct, ...(ev.rise5 !== undefined ? { rise5: ev.rise5 } : {}), safety: safetyRecord });
    this.store.save();
    if (mode === 'live') this.refreshBalance().catch(() => {});
    if (!info) {
      infoPromise.then((i) => {
        const p = this.book(mode)[ev.mint];
        if (i && p && !p.symbol) {
          p.symbol = i.symbol;
          p.name = i.name;
          this.store.save();
        }
      });
    }

    const links = [`<a href="${chartLink(ev.mint)}">Chart</a>`, `<a href="${txLink(signature)}">Their trade</a>`];
    if (result.signature) links.push(`<a href="${txLink(result.signature)}">Bot trade</a>`);
    const priceNote = gap == null ? '' : gap <= 0 ? ` · price ${pct(gap)} vs theirs (cheaper)` : ` · price ${pct(gap)} vs theirs`;
    await this.notify(
      [
        `🟢 <b>Copied BUY</b> · ${modeLabel(mode)}`,
        `<b>${who}</b> bought ${tokenName(pos)}`,
        `Bot ${mode === 'live' ? 'spent' : 'would spend'} ${fmtSol(costSol)} SOL → ${fmtToken(pos.amount, pos.decimals)} tokens`,
        `Done ${lagSec.toFixed(1)}s after their trade showed up${priceNote}`,
        safetyRecord.verdict === 'passed' ? `Scam filter: PASSED (${esc(describeChecks(safetyRecord.checks))})` : `⚠️ ${esc(safetyRecord.reason)}`,
        safetyRecord.rug ? `🧯 Rug shield: PASSED (${esc(describeChecks(safetyRecord.rug.checks))})` : null,
        feWallet ? `🥇 First-entry rule: ${who}'s first buy of this coin. I won't buy this coin again. Wins so far: ${feWallet.feWins ?? 0} of ${this.firstEntryCap()}.` : null,
        links.join(' · '),
      ]
        .filter((x) => x != null)
        .join('\n'),
      { replyMarkup: { inline_keyboard: [[{ text: '🔴 Sell now', callback_data: `s?:${mode === 'live' ? 'l' : 'p'}:a:${ev.mint}` }]] } },
    );
  }

  /**
   * Records why a buy was refused by one of the checks that tell Alex in their own message (stale SOL
   * price, too late, max positions, daily loss limit, daily limit): a skip entry with the reason, the
   * trader's transaction and the skipped counts, and nothing else. No message (each check sends its own
   * notice), no network read, and no await: it runs inside the buy's claim, where a pause would let two
   * buys pass the limits together. It never changes the decision; the caller still refuses the buy.
   */
  recordSkip(mode, owner, ev, signature, reason, kind) {
    this.state.stats[mode].skipped = (this.state.stats[mode].skipped ?? 0) + 1;
    this.countSkipToday(mode, reason);
    this.walletScore(mode, owner).skipped++;
    this.state.skips.push({ t: this.now(), mode, mint: ev.mint, symbol: null, source: owner, reason, kind, traderSig: signature ?? null });
    if (this.state.skips.length > 100) this.state.skips.splice(0, this.state.skips.length - 100);
    this.store.save();
    this.emit('skip', { mode, mint: ev.mint, source: owner, reason });
  }

  /**
   * v4.9.8 maxrise5: how much the coin rose in the 5 minutes before the trader's buy (0.44 = +44%), from its
   * pool's balance then and now, or null when it can't be told (a newer coin, a slow or failed answer, no pool).
   */
  async priceRise5(ev) {
    const pool = ev.traderRead?.pool;
    if (this.rise5Off || !pool || pool.tokensAfter == null || !(ev.blockTime > 0)) return null;
    try {
      const r = await Promise.race([this.rpc.getTransactionsBefore(ev.mint, ev.blockTime - 300), sleep(1000).then(() => null)]);
      return rise5(pool, poolTokensIn(r?.data, pool.owner, ev.mint));
    } catch (e) {
      if (e?.code === -32601 || /method not (found|available)/i.test(e?.message ?? '')) {
        this.rise5Off = true;
        this.log.warn("The 5-minute price check (maxrise5) needs Helius: this RPC doesn't offer it, so the check is off until the next start");
      } else this.log.warn(`5-minute price check of ${short(ev.mint)}: ${e?.message}`);
      return null;
    }
  }

  /** Records a buy we chose not to copy, and tells the owner why (once per token per day). */
  async skipBuy(mode, owner, ev, signature, reason, extra = {}) {
    this.log.info(`Skipped ${this.walletName(owner)}'s buy of ${ev.mint}: ${reason}`);
    const info = await Promise.race([this.rpc.getTokenInfo(ev.mint).catch(() => null), sleep(1200).then(() => null)]);
    this.state.stats[mode].skipped = (this.state.stats[mode].skipped ?? 0) + 1;
    this.countSkipToday(mode, reason);
    this.walletScore(mode, owner).skipped++;
    this.state.skips.push({ t: this.now(), mode, mint: ev.mint, symbol: info?.symbol ?? null, source: owner, reason, traderSig: signature, ...(ev.rise5 !== undefined ? { rise5: ev.rise5 } : {}), ...extra });
    if (this.state.skips.length > 100) this.state.skips.splice(0, this.state.skips.length - 100);
    this.store.save();
    this.emit('skip', { mode, mint: ev.mint, source: owner, reason });
    const token = info?.symbol ? `$${esc(info.symbol)}` : `<code>${short(ev.mint)}</code>`;
    await this.notifyOnce(
      `skip:${mode}:${ev.mint}`,
      `⏭ <b>Skipped</b> ${esc(this.walletName(owner))}'s buy of ${token} · ${modeLabel(mode)}\nWhy: ${esc(reason)}\n<a href="${chartLink(ev.mint)}">Chart</a> · <a href="${txLink(signature)}">Their trade</a>`,
    );
  }

  /**
   * Scam filter, part 1 (Step 2, fails closed): the token's own rules. Returns a verdict from
   * judgeMint: { verdict: 'passed' | 'blocked' | 'review', reason?, checks }. A read that fails is
   * tried once more; if it fails again the verdict is NEEDS REVIEW (never a pass). A PASSED result is
   * reused for at most 60 s, a BLOCKED one for 10 minutes; NEEDS REVIEW is never reused.
   */
  async tokenRisk(mint) {
    const hit = this.mintCache.get(mint);
    if (hit && hit.result?.verdict === 'passed' && this.now() - hit.at < SAFE_CACHE_MS) return hit.result;
    if (hit && hit.result?.verdict === 'blocked' && this.now() - hit.at < BLOCKED_CACHE_MS) return hit.result;
    let info;
    let error = null;
    for (let i = 0; i < 2; i++) {
      try {
        info = await this.rpc.getMintInfo(mint);
        error = null;
        break;
      } catch (e) {
        error = e;
        if (i === 0) await sleep(this.scamRetryMs ?? RETRY_WAIT_MS);
      }
    }
    if (error) {
      this.log.warn(`Scam filter couldn't read ${short(mint)} (${error.message}): NEEDS REVIEW, not copied`);
      return { verdict: 'review', reason: `the token couldn't be read (${String(error.message).slice(0, 80)})`, checks: { account: 'unreadable' } };
    }
    const result = judgeMint(info);
    if (result.verdict !== 'review') {
      this.mintCache.set(mint, { at: this.now(), result });
      if (this.mintCache.size > 500) this.mintCache.delete(this.mintCache.keys().next().value);
    }
    return result;
  }

  /**
   * Scam filter, part 2: a quote for selling `tokens` straight back. ok: true / false (no way out) /
   * null (couldn't check: a busy service, tried once more first). null is never a pass (judgeSellBack).
   */
  async sellBackQuote(mint, tokens) {
    for (let i = 0; ; i++) {
      try {
        const out = await this.jupiter.quoteOut(mint, SOL_MINT, tokens);
        return { ok: true, tokens, out };
      } catch (e) {
        const why = (typeof e?.message === 'string' ? e.message : 'unknown error').replace(/^Jupiter:\s*/, '');
        // Only "no route" (Jupiter's 400 for a token nobody trades) means there's no way out; any other
        // refusal (a bad key, an unreadable answer) can't establish anything: NEEDS REVIEW (review L2).
        if (!e?.retryable && e?.status === 400 && /route|liquidity|not tradable|no.*market/i.test(why)) return { ok: false, why };
        if (!e?.retryable) return { ok: null, why };
        if (i >= 1) {
          this.log.warn(`Scam filter couldn't get a sell quote (${why}): NEEDS REVIEW, not copied`);
          return { ok: null, why };
        }
        await sleep(this.scamRetryMs ?? RETRY_WAIT_MS);
      }
    }
  }

  // ---------------------------------------------------------------- selling

  async copySell(owner, ev, signature) {
    for (const mode of MODES) {
      const key = `${mode}:${ev.mint}`;
      while (this.inFlight.has(key)) await this.inFlight.get(key).catch(() => {});
      const pos = this.book(mode)[ev.mint];
      if (!pos || pos.source !== owner) {
        await this.noteLateTraderSell(mode, owner, ev);
        continue;
      }
      if (pos.trader) addTraderSell(pos.trader, ev, this.now());
      const fraction = ev.fraction >= 0.97 ? 1 : ev.fraction;
      if (!(fraction >= 0.01)) {
        this.store.save();
        continue;
      }
      const what = fraction === 1 ? 'everything' : `${Math.round(fraction * 100)}%`;
      // v4.9.8: your rule may say not to copy this sell (copysells 0, or a sell smaller than copysellmin).
      const ignored = this.sellRuleIgnores(fraction);
      if (ignored) {
        this.store.save();
        await this.noteIgnoredSell(mode, pos, `${this.walletName(owner)} sold ${fraction === 1 ? 'all' : `${Math.round(fraction * 100)}%`} of their coins`, ignored);
        continue;
      }
      // v4.9.8: a sell in the first copySellWaitSec seconds after our buy waits until our coin is that old.
      if (await this.deferCopySell(mode, pos, owner, fraction, signature)) continue;
      await this.sellPosition(mode, ev.mint, fraction, `${this.walletName(owner)} sold ${what}`, { traderSig: signature, retries: 2, kind: 'copied' });
    }
  }

  /** v4.9.8: how long (ms) a trader's sell right after our buy waits before it is copied (copysellwait; 0 = off). */
  copySellWaitMs() {
    const v = Number(this.settings().copySellWaitSec ?? 0);
    return v > 0 ? v * 1000 : 0;
  }

  /**
   * v4.9.8 "wait before copying an early sell": when our position is younger than copySellWaitSec, the
   * trader's sell of `fraction` (null = the trader no longer holds the coin, seen by the missed-sell check)
   * is kept on the position (saved, so it survives a restart) and carried out by the exit checker once the
   * position is that old, at the price then. Several sells add up the way copying them one by one would
   * (50%, then 50% of the rest = 75%); a full exit = everything. Returns true when the sell was deferred.
   * Nothing is deferred during an emergency stop (the sell is refused and reported, as always) or for a
   * locked live position (R1.3: refused and reported at once).
   */
  async deferCopySell(mode, pos, owner, fraction, signature) {
    const wait = this.copySellWaitMs();
    const age = this.now() - pos.openedAt;
    if (!wait || !(age < wait) || this.emergencyStop() || liveLocked(mode)) return false;
    const prev = pos.pendingCopySell;
    const before = Math.min(1, Math.max(0, Number(prev?.fraction) || 0));
    const f = fraction == null || fraction >= 1 || before >= 1 ? 1 : 1 - (1 - before) * (1 - fraction);
    const traderSig = signature ?? prev?.traderSig ?? null;
    pos.pendingCopySell = { fraction: f, owner, traderSig, at: prev?.at ?? this.now(), sells: (prev?.sells ?? 0) + 1, ...(traderSig ? {} : { missed: true }) };
    this.store.save();
    const secs = Math.round(wait / 1000);
    const name = this.walletName(owner);
    const what = fraction == null ? 'no longer holds it (sold while the bot wasn\'t looking)' : `sold ${fraction >= 1 ? 'all' : `${Math.round(fraction * 100)}%`} of their coins`;
    this.log.info(`Waiting to copy ${name}'s sell of ${pos.mint} (${what}): our coin is ${Math.round(age / 1000)} s old, copysellwait ${secs} s`);
    await this.notifyOnce(
      `sellwait:${mode}:${pos.mint}:${pos.openedAt}`,
      [
        `⏳ <b>${esc(name)}</b> ${esc(what)} ${Math.round(age / 1000)} s after our buy of ${tokenName(pos)} · ${modeLabel(mode)}`,
        `Your rule (copysellwait ${secs}): I copy it when our coin is ${secs} s old (in ${Math.max(0, Math.round((wait - age) / 1000))} s), at the price then. Your stop-loss, take-profit and crash exit still work meanwhile.`,
        "I won't repeat this for this coin today.",
      ].join('\n'),
    );
    return true;
  }

  /**
   * v4.9.8: carries out the trader sells that waited (copysellwait) once their position is old enough.
   * Run by the exit checker, after the price exits (a coin they already sold has nothing left to wait for).
   */
  async runPendingCopySells() {
    const wait = this.copySellWaitMs();
    for (const mode of MODES) {
      for (const pos of this.positionsList(mode)) {
        const p = pos.pendingCopySell;
        if (!p || this.now() - pos.openedAt < wait) continue;
        if (this.inFlight.has(`${mode}:${pos.mint}`) || this.sellBackoff(pos)) continue;
        const f = Math.min(1, Math.max(0, Number(p.fraction) || 0));
        const ignored = f >= 0.01 ? this.sellRuleIgnores(f) : 'nothing to sell';
        if (ignored) {
          // Your rule changed during the wait (copysells 0): the sell is dropped, as it would be now.
          this.log.info(`Dropped the waiting sell of ${pos.mint}: ${ignored}`);
          delete pos.pendingCopySell;
          this.store.save();
          continue;
        }
        const name = this.walletName(p.owner ?? pos.source);
        const waited = Math.max(0, Math.round((this.now() - (Number(p.at) || this.now())) / 1000));
        const r = p.traderSig
          ? await this.sellPosition(mode, pos.mint, f, `${name} sold ${f >= 1 ? 'everything' : `${Math.round(f * 100)}%`} (copied after waiting ${waited} s)`, { traderSig: p.traderSig, auto: true, retries: 2, kind: 'copied' }) // auto: it is tried again by itself
          : await this.sellPosition(mode, pos.mint, 1, `${name} no longer holds it (sold while the bot wasn't looking; copied after waiting ${waited} s)`, { auto: true, kind: 'missed-sell' });
        // A failed sale keeps the waiting sell (tried again after the usual pause); a done one clears it.
        if (r && this.book(mode)[pos.mint] === pos) {
          delete pos.pendingCopySell;
          this.store.save();
        }
      }
    }
  }

  /**
   * v4.9.8: why your settings say not to copy a trader's sell of `fraction` (0–1) of their coins, or null
   * (copy it). copysells 0: no trader sell is copied. copysellmin N: only a sell of at least N% of their
   * coins, or one that empties their bag (97%+, like everywhere else), is copied.
   */
  sellRuleIgnores(fraction) {
    const s = this.settings();
    if (Number(s.copySells ?? 1) === 0) return "you turned off copying the traders' sells (copysells 0)";
    const min = Number(s.copySellMinPct ?? 0);
    if (min > 0 && fraction < 1 && fraction < min / 100) return `it was under ${min}% of their coins (copysellmin ${min})`;
    return null;
  }

  /**
   * v4.9.8: a trader's sell that your rule did not copy. Logged, and told once per coin per day (quietly:
   * no sound-worthy "SOLD" message). The coin is then sold only by your own exits.
   */
  async noteIgnoredSell(mode, pos, what, why) {
    const key = `sellrule:${mode}:${pos.mint}:${pos.openedAt}`;
    if (this.daily().notified[key]) return;
    this.log.info(`Not copying a sell of ${pos.mint}: ${what}, but ${why}`);
    const s = this.exitSettings(pos);
    const ownExit = s.stopLossPct > 0 || s.takeProfitPct > 0 || s.trailingStopPct > 0 || (s.ladderPct > 0 && !pos.ladderDone) || Number(s.timeStopMin ?? 0) > 0 || Number(s.crashExitPct ?? 0) > 0;
    await this.notifyOnce(
      key,
      [
        `ℹ️ Not copied: ${esc(what)} (${tokenName(pos)}) · ${modeLabel(mode)}`,
        `Your rule: ${esc(why)}.`,
        ownExit ? 'The bot keeps the coin and sells it with your own exits (stop-loss, take-profit, ladder, trailing stop, time stop).' : '⚠️ None of your own exits is on, so the coin stays open until you sell it (Settings → Selling).',
        "I won't repeat this for this coin today.",
      ].join('\n'),
    );
  }

  /**
   * Sells `fraction` (0–1) of a position. Safe to call from several places at once.
   * `retries`: quick extra tries when a sell fails on a passing error (a busy Jupiter, a dropped
   * connection), used for copied sells and when you sell yourself. Only the last failure is reported.
   */
  /** R2: why new buys are blocked by the state file, or null. */
  saveBlockReason() {
    const st = this.store;
    if (st?.tradingStop) return st.tradingStop;
    if (st?.saveFail) return 'saving to disk is failing (sells and exits continue)';
    return null;
  }

  async sellPosition(mode, mint, fraction, reason, { traderSig = null, auto = false, retries = 0, kind = null, source = null, expect = null } = {}) {
    if (liveLocked(mode)) return this.blockLiveSale(mint, fraction, reason, { traderSig, auto, kind, source }); // R1.3 live lock
    // R2: another program changed state.json; R3: a restored state waits for review: no sales at all.
    if (this.store?.tradingStop) {
      this.log.warn(`Not selling ${mint}: ${this.store.tradingStop}`);
      return null;
    }
    // 4e: during an emergency stop only manual sales run (they carry `expect`: bound to the exact
    // position you confirmed). Automatic exits, copied sells and missed-sell checks are refused.
    if (this.emergencyStop() && !expect) {
      this.log.warn(`Emergency stop: not selling ${mint} automatically (${reason})`);
      const pos = this.book(mode)[mint];
      if (pos) await this.notifyOnce(`estop-sell:${mode}:${mint}:${pos.openedAt}`, `🛑 Emergency stop: I didn't sell ${tokenName(pos)} automatically (${esc(reason)}). It is still open; you can sell it by hand.`).catch(() => {});
      return null;
    }
    const key = `${mode}:${mint}`;
    while (this.inFlight.has(key)) await this.inFlight.get(key).catch(() => {});
    const pos = this.book(mode)[mint];
    // L19 (R1.3): a sale you confirmed (`expect` = the position's openedAt and buyTx) is checked again
    // here, after any sale of the same coin has finished: a position that closed, or that was bought
    // again since, is never sold. It sells nothing and says why. Automatic exits pass no `expect`.
    if (expect) {
      if (!pos) return { expectFailed: 'closed' };
      if (pos.openedAt !== expect.openedAt || (expect.buyTx !== undefined && (pos.buyTx ?? null) !== (expect.buyTx ?? null))) return { expectFailed: 'reopened' };
      expect.amount = pos.amount; // exactly what this sale is about to process (for the report)
    }
    if (!pos) return null;
    const attempt = async () => {
      // 4a: what this sale is about; checked again before every retry.
      const first = { amount: pos.amount, openedAt: pos.openedAt, buyTx: pos.buyTx ?? null, startedAt: this.now() };
      for (let i = 0; ; i++) {
        // 4e: no retry during an emergency stop (a manual sale that fails is not tried again by itself).
        const mayRetry = i < retries && !this.emergencyStop();
        const failsBefore = pos.sellFails ?? 0;
        const r = await this.doSell(mode, pos, Math.min(1, fraction), reason, traderSig, auto, mayRetry);
        const failed = !r && (pos.sellFails ?? 0) > failsBefore && this.book(mode)[mint] === pos;
        if (!failed || i >= retries) return r;
        if (this.emergencyStop()) {
          await this.notify(`🛑 The sale of ${tokenName(pos)} failed and the emergency stop is on, so I didn't try again. Nothing more was sold. You can sell it by hand.`);
          return r;
        }
        await sleep(this.sellRetryMs ?? 700 * (i + 1));
        // 4e: a stop that started during the wait ends the retries (checked after the wait, right before the retry).
        if (this.emergencyStop()) {
          await this.notify(`🛑 The sale of ${tokenName(pos)} failed and the emergency stop is now on, so I didn't try again. Nothing more was sold.`);
          return r;
        }
        const why = this.retryCheck(mode, mint, pos, first);
        if (why) {
          this.log.warn(`Not retrying the sale of ${mint}: ${why}`);
          await this.notify(`ℹ️ I didn't retry the sale of ${tokenName(pos)}: ${why}. Nothing more was sold.`);
          return r;
        }
      }
    };
    const run = attempt();
    this.inFlight.set(key, run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * 4a: before retrying a failed sale, the position is read again from the bot's own records. The
   * retry runs only if it is still exactly the position this sale was for, with the same amount, and
   * no sale of it was recorded since. Returns why not, or null.
   */
  retryCheck(mode, mint, pos, first) {
    const now = this.book(mode)[mint];
    if (!now) return 'the position is already closed';
    if (now !== pos || now.openedAt !== first.openedAt || (now.buyTx ?? null) !== first.buyTx) return 'the coin was sold and bought again since';
    if (String(now.amount) !== String(first.amount)) return 'its amount changed since';
    const soldSince = (this.state.history ?? []).some((h) => h.side === 'sell' && h.mode === mode && h.mint === mint && h.t >= first.startedAt);
    if (soldSince) return 'a sale of it was already recorded';
    return null;
  }

  // ---------------------------------------------------------------- 4e emergency stop

  /** The active emergency stop, or null (a damaged record counts as active). */
  emergencyStop() {
    return stopOf(this.state);
  }

  /**
   * Turns the emergency stop on (no confirmation: stopping is always safe). Saved onto the disk before
   * it is reported. If the save fails, the stop still holds here and the save is retried.
   * Returns { stop, already, saved, error? }.
   */
  startEmergencyStop({ source = 'unknown' } = {}) {
    const existing = this.emergencyStop();
    if (existing) return { stop: existing, already: true, saved: true };
    this.state.emergencyStop = { at: this.now(), source: String(source).slice(0, 40) };
    this.log.warn(`EMERGENCY STOP (${source}): all automatic trading and AI actions are stopped`);
    const info = { cancelledApprovals: 0 };
    this.emit('emergency-stop', info); // the AI toolbox cancels its pending approvals
    try {
      this.store.saveNow();
      return { stop: this.state.emergencyStop, already: false, saved: true, cancelledApprovals: info.cancelledApprovals };
    } catch (e) {
      this.log.error(`The emergency stop could not be saved to disk (${e.message}); it still holds, and saving is retried`);
      this.store.save();
      return { stop: this.state.emergencyStop, already: false, saved: false, error: e.message, cancelledApprovals: info.cancelledApprovals };
    }
  }

  /**
   * 4e: a manual dashboard sale during the stop: a single-use confirmation bound to this stop and this
   * exact position, valid for 10 minutes (memory only: a restart cancels it). Returns { id, expiresAt }.
   */
  createManualConfirm({ mode, mint, openedAt }) {
    const stop = this.emergencyStop();
    if (!stop) return null;
    this.manualConfirms ??= new Map();
    for (const [k, v] of this.manualConfirms) if (!(this.now() - v.at <= MANUAL_CONFIRM_MS)) this.manualConfirms.delete(k);
    const id = newOfferId();
    this.manualConfirms.set(id, { mode, mint, openedAt: Number(openedAt), at: this.now(), stopAt: stop.at });
    return { id, expiresAt: this.now() + MANUAL_CONFIRM_MS };
  }

  /** Uses up a manual-sale confirmation. Returns null if it may be used, or why not. */
  takeManualConfirm(id, { mode, mint, openedAt }) {
    const stop = this.emergencyStop();
    const c = this.manualConfirms?.get(String(id ?? ''));
    if (!c) return 'This sale confirmation is unknown or was already used.';
    this.manualConfirms.delete(String(id));
    if (!stop || c.stopAt !== stop.at) return 'This sale confirmation is from another emergency stop.';
    if (!(this.now() - c.at <= MANUAL_CONFIRM_MS)) return 'This sale confirmation expired (10 minutes).';
    if (c.mode !== mode || c.mint !== mint || c.openedAt !== Number(openedAt)) return 'This sale confirmation is for another position.';
    return null;
  }

  /** What resuming would do: positions held, and those an automatic exit would sell at once. */
  resumeSummary() {
    const s = this.settings();
    const due = [];
    let held = 0;
    for (const mode of MODES) {
      for (const pos of this.positionsList(mode)) {
        held++;
        const d = exitDecision(pos, pos.lastValueSol ?? null, this.exitSettings(pos, s), { trailArm: TRAIL_ARM, now: this.now() });
        if (d) due.push({ mode, mint: pos.mint, symbol: pos.symbol ?? null, kind: d.kind, change: d.change });
        // v4.9.8: a copied sell that waited (copysellwait) and is now due also runs at once.
        else if (pos.pendingCopySell && this.now() - pos.openedAt >= this.copySellWaitMs()) {
          due.push({ mode, mint: pos.mint, symbol: pos.symbol ?? null, kind: 'waiting copied sell', change: pos.lastValueSol != null && pos.costSol > 0 ? pos.lastValueSol / pos.costSol - 1 : null });
        }
      }
    }
    return { held, due, wallets: Object.keys(this.state.wallets ?? {}).length };
  }

  /** Step 1 of resuming: a single-use offer, bound to this stop, valid for 10 minutes. */
  offerResume() {
    const stop = this.emergencyStop();
    if (!stop) return null;
    if (stop.damaged) this.state.emergencyStop = { at: 0, source: 'unreadable record' };
    const offer = { id: newOfferId(), at: this.now() };
    this.state.emergencyStop.resumeOffer = offer;
    this.store.save();
    return { id: offer.id, expiresAt: offer.at + RESUME_OFFER_MS, stopAt: this.state.emergencyStop.at, ...this.resumeSummary() };
  }

  /**
   * Step 2: "Yes, resume all automatic trading" with the offer's id. Saved before it takes effect; if
   * the save fails, the stop stays on. Returns { ok } or { error }.
   */
  resumeFromStop(id) {
    const stop = this.emergencyStop();
    if (!stop) return { error: 'The emergency stop is not on.' };
    const offer = stop.resumeOffer;
    if (!offer || typeof offer !== 'object' || typeof offer.id !== 'string' || String(id ?? '') !== offer.id) return { error: 'This resume button is not the current one (or was already used). The emergency stop is still on.' };
    if (!(this.now() - offer.at <= RESUME_OFFER_MS)) return { error: 'This resume button expired (10 minutes). The emergency stop is still on.' };
    const before = { ...stop };
    delete before.resumeOffer; // the offer is used up either way
    this.state.emergencyStop = null;
    try {
      this.store.saveNow();
    } catch (e) {
      this.state.emergencyStop = before;
      return { error: `I couldn't save to disk (${e.message}), so the emergency stop stays on. Nothing was resumed.` };
    }
    this.log.warn('Emergency stop lifted by the owner: automatic trading resumes');
    return { ok: true };
  }

  /** After a failed automatic sell, wait a while before trying again (2 min, 4 min, … up to 30 min). */
  sellBackoff(pos) {
    if (!pos.sellFailedAt) return false;
    return this.now() - pos.sellFailedAt < Math.min(30, 2 * (pos.sellFails ?? 1)) * 60_000;
  }

  async doSell(mode, pos, fraction, reason, traderSig, auto = false, quietFail = false) {
    // R1.3 live lock: before the balance read and before either place that removes a position.
    if (liveLocked(mode)) {
      this.refuseLive('sell', pos.mint);
      return null;
    }
    const posAmount = BigInt(pos.amount);
    const share = (base) => (base * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
    let amount;
    if (mode === 'live') {
      if (!this.keypair) throw new Error('no bot wallet loaded');
      let onChain = null;
      try {
        onChain = (await this.rpc.getTokenBalance(this.keypair.address, pos.mint)).amount;
      } catch (e) {
        this.log.warn(`Could not read bot balance of ${pos.mint}: ${e.message}`);
      }
      if (onChain === 0n) {
        delete this.book(mode)[pos.mint];
        this.store.save();
        await this.notify(`ℹ️ The bot wallet no longer holds ${tokenName(pos)} (sold or moved outside the bot?), so I removed it from the positions.`);
        return null;
      }
      amount = liveSaleAmount({ fraction, posAmount, onChain });
    } else {
      amount = fraction >= 1 ? posAmount : share(posAmount);
    }
    if (amount <= 0n) return null;

    let result;
    try {
      result = mode === 'live' ? await this.liveSwap(pos.mint, SOL_MINT, amount, { attempts: 3 }) : await this.paperSwap(pos.mint, SOL_MINT, amount);
    } catch (e) {
      // Automatic exits (stop-loss, trailing stop, missed-sell check) retry on their own, so
      // they report a failure at most every 30 minutes instead of on every try.
      const now = this.now();
      pos.sellFails = (pos.sellFails ?? 0) + 1;
      pos.sellFailedAt = now;
      const quiet = quietFail || (auto && pos.sellFailNotifiedAt && now - pos.sellFailNotifiedAt < 30 * 60_000);
      this.store.save();
      if (!quiet) {
        pos.sellFailNotifiedAt = now;
        await this.notify(
          `❌ Sell of ${tokenName(pos)} failed (${esc(reason)})\nReason: ${esc(e.message)}\n${auto ? "I'll keep trying by myself every few minutes (quietly). You can also sell it yourself with /sell." : 'Try again with /sell'}`,
        );
      }
      return null;
    }
    delete pos.sellFails;
    delete pos.sellFailedAt;
    delete pos.sellFailNotifiedAt;

    const closing = fraction >= 1 || amount >= posAmount;
    const soldShare = closing ? 1 : Number(amount) / Number(posAmount);
    const costPart = pos.costSol * soldShare;
    const solOut = Number(result.outAmount) / LAMPORTS_PER_SOL;
    if (Number(amount) > 0) this.notePrice(mode, pos.mint, solOut / Number(amount)); // v4.9.5 "already up" rule
    const pnl = solOut - costPart;
    const stats = this.state.stats[mode];
    const score = this.walletScore(mode, pos.source);
    this.daily().pnl[mode] += pnl;
    stats.sells++;
    stats.realizedSol += pnl;
    score.sells++;
    score.realizedSol += pnl;
    pos.realizedSol = (pos.realizedSol ?? 0) + pnl;
    if (closing) {
      // v4.9.5 first-entry rule: a closed win from a coin bought under it counts toward the win cap.
      const feW = pos.firstEntry ? this.state.wallets[pos.source] : null;
      if (feW?.firstEntry && pos.realizedSol > 0) feW.feWins = (feW.feWins ?? 0) + 1;
      if (pos.realizedSol >= 0) {
        stats.wins++;
        score.wins++;
        score.streak = 0;
      } else {
        stats.losses++;
        score.losses++;
        score.streak = (score.streak ?? 0) + 1;
      }
      this.recordTrip(mode, pos, reason, traderSig ? 'copied' : auto ? 'auto' : 'you');
      delete this.book(mode)[pos.mint];
    } else {
      pos.amount = (posAmount - amount).toString();
      pos.costSol -= costPart;
      // The best/last values were for the whole position: scale them to what is left, so the
      // trailing stop doesn't see a "drop" that is only the part we sold.
      if (pos.peakSol > 0) pos.peakSol *= 1 - soldShare;
      if (pos.lastValueSol != null) pos.lastValueSol *= 1 - soldShare;
    }
    this.pushHistory({ mode, side: 'sell', mint: pos.mint, symbol: pos.symbol, sol: solOut, pnlSol: pnl, source: pos.source, reason, sig: result.signature, traderSig });
    this.store.save();
    if (mode === 'live') this.refreshBalance().catch(() => {});

    const links = [`<a href="${chartLink(pos.mint)}">Chart</a>`];
    if (traderSig) links.push(`<a href="${txLink(traderSig)}">Their trade</a>`);
    if (result.signature) links.push(`<a href="${txLink(result.signature)}">Bot trade</a>`);
    await this.notify(
      [
        `${pnl >= 0 ? '🔵' : '🔴'} <b>${traderSig ? 'Copied SELL' : 'SOLD'}</b> · ${modeLabel(mode)}`,
        `${tokenName(pos)}: ${esc(reason)}`,
        `Bot ${mode === 'live' ? 'got' : 'would get'} ${fmtSol(solOut)} SOL for ${closing ? 'the whole position' : `${Math.round(soldShare * 100)}% of it`}`,
        `Profit: <b>${fmtSigned(pnl)} SOL</b> (${pct(costPart > 0 ? pnl / costPart : 0)})`,
        closing ? `Position closed. Total on this token: ${fmtSigned(pos.realizedSol)} SOL` : `Still holding the rest.`,
        links.join(' · '),
      ].join('\n'),
    );
    if (closing) {
      await this.maybePauseWallet(mode, pos.source);
      await this.maybeWinCap(mode, pos.source);
      // v4.9.0 circuit breaker: one coin closed at a rug-size loss pauses its trader at once.
      const cost = pos.boughtSol ?? pos.costSol;
      if (isRugLoss(pos.realizedSol ?? pnl, cost, this.settings())) {
        await this.rugBreaker(mode, pos.source, `${plainName(pos)} closed at ${pct(cost > 0 ? (pos.realizedSol ?? pnl) / cost : 0)}`, pos.mint);
      }
    }
    return { solOut, pnl, closed: closing };
  }

  /**
   * v4.9.5 first-entry rule: after firstEntryCap() closed wins, stop copying the wallet's buys (its open
   * coins are still sold as usual) until you turn it back on (/resume NAME, the app's chat or Wallets).
   * Told in Telegram and in the app's chat.
   */
  async maybeWinCap(mode, owner) {
    const w = this.state.wallets[owner];
    if (!w?.firstEntry || w.paused) return;
    const cap = this.firstEntryCap();
    const wins = w.feWins ?? 0;
    if (wins < cap) return;
    w.paused = true;
    w.pausedAt = this.now();
    w.pausedWhy = 'wincap';
    const trades = `${wins} trade${wins === 1 ? '' : 's'}`;
    this.addNotice('wincap', `🏁 Stopped copying ${w.name}: it won ${trades} under the first-entry rule. Type /resume ${w.name} to copy it again.`);
    this.store.save();
    this.log.warn(`First-entry rule: stopped copying ${w.name} after ${trades} won`);
    const open = this.positionsList(mode).filter((p) => p.source === owner).length;
    await this.notify(
      [
        `🏁 <b>First-entry rule: stopped copying ${esc(w.name)}</b> · ${modeLabel(mode)}`,
        `It won ${trades} (your limit is ${cap}). Wallets like this tend to get rugged after a win or two, so I stop here and keep the wins.`,
        open ? `Its ${open} open coin${open === 1 ? ' is' : 's are'} still sold as usual (when it sells, or by your exit rules).` : null,
        `To copy it again: <code>/resume ${esc(w.name)}</code> (here or in the app's chat), or Wallets in the app. The win count then starts again.`,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  /** Auto-pause: stop copying a wallet's buys after N losing trades in a row (sells are still copied). */
  async maybePauseWallet(mode, owner) {
    const n = Number(this.settings().autoPauseLosses ?? 0);
    const w = this.state.wallets[owner];
    const streak = this.state.walletStats?.[mode]?.[owner]?.streak ?? 0;
    if (!(n > 0) || !w || w.paused || streak < n) return;
    w.paused = true;
    w.pausedAt = this.now();
    this.store.save();
    await this.notify(`⏸ <b>Stopped copying ${esc(w.name)}'s buys</b> · ${modeLabel(mode)}
The last ${streak} trades copied from them all lost money (your limit is ${n} in a row). Their sells are still copied.
To copy them again: <code>/resume ${esc(w.name)}</code> or Wallets in the app.`);
  }

  // ---------------------------------------------------------------- R1.3 live lock

  /** A refused live action: logged (at most every 10 min per action and coin), nothing else happens. */
  refuseLive(action, mint) {
    const key = `${action}:${mint ?? ''}`;
    this.liveRefusedAt ??= new Map();
    const now = this.now();
    if (!(now - (this.liveRefusedAt.get(key) ?? 0) < 600_000)) {
      this.liveRefusedAt.set(key, now);
      this.log.warn(`Live ${action} refused${mint ? ` (${mint})` : ''}: the safety lock is active`);
    }
    return null;
  }

  /**
   * A live sale the lock refused (any route: copied, price exits, missed sell, manual). Nothing is
   * sold and the position is not touched: the event is recorded, and the owner is alerted (with a
   * limit), with a one-time button to mute alerts for this exact position.
   */
  async blockLiveSale(mint, fraction, reason, { traderSig = null, auto = false, kind = null, source = null } = {}) {
    const pos = this.book('live')[mint];
    if (!pos) return null;
    const k = kind ?? (traderSig ? 'copied' : auto ? 'auto' : 'manual');
    const now = this.now();
    const { alert } = recordBlockedExit(this.state, { mint, symbol: pos.symbol ?? null, kind: k, traderSig, source, fraction, reason, openedAt: pos.openedAt ?? null, buyTx: pos.buyTx ?? null, pos }, now);
    this.refuseLive('sell', mint);
    let markup = null;
    if (alert) markup = { inline_keyboard: [[{ text: '🔕 Mute alerts for this coin', callback_data: `lm!:${alertButton(this.state, pos, 'mute', now)}` }]] };
    this.store.save();
    if (alert) await this.notify(blockedExitAlert(tokenName(pos), esc(reason)), { replyMarkup: markup });
    return null;
  }

  // ---------------------------------------------------------------- swaps

  async liveSwap(inputMint, outputMint, amount, { attempts = 1, since = null, maxAgeMs = Infinity, firstOrder = null } = {}) {
    if (LIVE_LOCK) throw Object.assign(new Error('live trading is locked by the safety lock (nothing was ordered or signed)'), { retryable: false, liveLocked: true });
    if (!this.keypair) throw new Error('no bot wallet loaded');
    const s = this.settings();
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      if (i > 0 && since != null && this.now() - since > maxAgeMs) {
        lastErr = new Error(`${lastErr?.message ?? 'failed'}; too late to retry`);
        break;
      }
      try {
        // The buy path already fetched an order (to check the price first); use it for the first try.
        const order = i === 0 && firstOrder ? firstOrder : await this.jupiter.order({ inputMint, outputMint, amount, taker: this.keypair.address, slippageBps: s.slippageBps || undefined });
        if (!order.transaction) throw orderError(order);
        const { signed, txid } = signTransaction(order.transaction, this.keypair);
        const res = await this.jupiter.execute({ signedTransaction: signed, requestId: order.requestId });
        if (res.status !== 'Success') {
          const err = new Error(`the swap didn't go through (Jupiter code ${res.code}${res.error ? `: ${res.error}` : ''})`);
          err.retryable = true;
          throw err;
        }
        return {
          signature: res.signature ?? txid,
          inAmount: BigInt(res.totalInputAmount ?? res.inputAmountResult ?? amount),
          outAmount: BigInt(res.totalOutputAmount ?? res.outputAmountResult ?? order.outAmount ?? 0),
        };
      } catch (e) {
        lastErr = e;
        this.log.warn(`Swap attempt ${i + 1}/${attempts} failed: ${e.message}`);
        if (e.retryable === false) break;
      }
    }
    throw lastErr;
  }

  /** After a lost connection mid-trade: did the tokens arrive anyway? Then track them as bought. */
  async recoverUnknownBuy(mint, lamports, { waitMs = this.recoverWaitMs ?? 4000, tries = 3 } = {}) {
    for (let i = 0; i < tries; i++) {
      await sleep(waitMs);
      try {
        const { amount } = await this.rpc.getTokenBalance(this.keypair.address, mint);
        if (amount > 0n) return { signature: null, inAmount: lamports, outAmount: amount };
      } catch {}
    }
    return null;
  }

  /** Practice mode: ask Jupiter for the real price right now, but don't trade. */
  async paperSwap(inputMint, outputMint, amount) {
    const order = await this.jupiter.order({ inputMint, outputMint, amount });
    if (order.outAmount == null || String(order.outAmount) === '0') {
      throw new Error(order.errorMessage || 'Jupiter has no price for this token');
    }
    return { signature: null, inAmount: BigInt(order.inAmount ?? amount), outAmount: BigInt(order.outAmount) };
  }

  /** What a position would sell for now. `maxAgeMs` lets screens reuse a price that's a few seconds old. */
  async positionValue(pos, { maxAgeMs = 0 } = {}) {
    if (maxAgeMs > 0 && pos.lastValueSol != null && this.now() - (pos.lastValueAt ?? 0) < maxAgeMs) return pos.lastValueSol;
    const out = await this.jupiter.quoteOut(pos.mint, SOL_MINT, pos.amount);
    pos.lastValueSol = Number(out) / LAMPORTS_PER_SOL;
    pos.lastValueAt = this.now();
    // A small price history for the mini charts: value ÷ cost (unchanged by partial sells), one point a minute, last hour.
    if (pos.costSol > 0 && this.now() - (pos.sparkAt ?? 0) >= 50_000) {
      pos.spark = [...(pos.spark ?? []), Math.round((pos.lastValueSol / pos.costSol) * 10000) / 10000].slice(-60);
      pos.sparkAt = this.now();
    }
    // v4.9.5 "already up" rule: the value counts as a price seen for the coin. A coin bought before
    // v4.9.5 gets its first-buy reference from this position.
    if (Number(pos.amount) > 0) {
      const mode = this.book('live')[pos.mint] === pos ? 'live' : 'practice';
      if (!this.firstBuys(mode)[pos.mint] && pos.costSol > 0) this.noteFirstBuy(mode, pos.mint, pos.costSol / Number(pos.amount));
      this.notePrice(mode, pos.mint, pos.lastValueSol / Number(pos.amount));
    }
    // Remember the best value seen (for the trailing stop and the Positions screen).
    if (!(pos.peakSol >= pos.lastValueSol)) {
      pos.peakSol = pos.lastValueSol;
      this.store.save();
    }
    return pos.lastValueSol;
  }

  // ---------------------------------------------------------------- background checks

  /** Once a minute: a fresh value for each open coin (prices under 45 s old are reused), for the mini charts. */
  async samplePrices() {
    let n = 0;
    for (const mode of MODES) {
      for (const pos of this.positionsList(mode)) {
        await this.positionValue(pos, { maxAgeMs: 45_000 }).catch(() => null);
        n++;
      }
    }
    if (n) this.store.save();
  }

  // ---------------------------------------------------------------- v4.12.0 live stop-loss

  /** The launch curves of the open practice coins, while the live stop-loss has something to watch for. */
  priceWatchList() {
    const s = this.settings();
    if (!Number(s.liveStop ?? 0) || !(s.stopLossPct > 0 || Number(s.crashExitPct) > 0)) return [];
    return this.positionsList('practice').filter((p) => p.mint.endsWith('pump')).map((p) => curveAddress(p.mint)).filter(Boolean);
  }

  /** Every second: tells the feed which curves to watch, when that changed. */
  syncPriceWatch() {
    const list = this.priceWatchList();
    const key = list.join();
    if (key === this.watchedCurves) return;
    this.watchedCurves = key;
    this.emit('price-watch', list);
  }

  /** The live exit due at `value` SOL: { crash } or { stop }, or null. Never a take-profit (see CHANGES.md, v4.12.0). */
  liveExit(pos, value) {
    const s = this.settings();
    const crash = crashed(pos, value, pos.lastValueSol ?? null, s); // against the last 20-second check, as always
    if (crash) return { crash };
    const d = exitDecision(pos, value, { stopLossPct: s.stopLossPct }, { trailArm: TRAIL_ARM });
    return d ? { stop: d } : null;
  }

  /**
   * A trade on the launch curve of an open coin. When the curve says the stop-loss or the crash exit is
   * passed, Jupiter is asked at once, and the coin is sold only if Jupiter's price says so too. Jupiter can
   * be a moment behind, so it is asked up to 4 times while the curve still says so, then not for 5 seconds.
   */
  async onCurve(address, data) {
    if (!Number(this.settings().liveStop ?? 0) || this.emergencyStop()) return;
    const curve = readCurve(data);
    if (!curve) return;
    const mode = 'practice';
    const pos = this.positionsList(mode).find((p) => p.mint.endsWith('pump') && curveAddress(p.mint) === address);
    if (!pos || !(pos.costSol > 0)) return;
    const key = `${mode}:${pos.mint}`;
    this.curves ??= new Map();
    this.curves.set(key, curve);
    if (this.curves.size > 200) this.curves.delete(this.curves.keys().next().value);
    const due = () => this.liveExit(pos, curveValueSol(this.curves.get(key) ?? curve, pos.amount));
    if (!due() || this.exitBusy.has(key) || this.inFlight.has(key) || this.sellBackoff(pos) || this.now() < (this.liveWait.get(key) ?? 0)) return;
    this.exitBusy.add(key);
    try {
      for (let i = 0; i < 4; i++) {
        if (i) await sleep(this.liveRetryMs ?? 500);
        if (this.book(mode)[pos.mint] !== pos || this.emergencyStop() || !due()) return;
        const out = await this.jupiter.quoteOut(pos.mint, SOL_MINT, pos.amount).catch(() => null);
        const value = out == null ? null : Number(out) / LAMPORTS_PER_SOL;
        const exit = value == null ? null : this.liveExit(pos, value);
        if (!exit) continue;
        if (this.book(mode)[pos.mint] !== pos) return;
        if (exit.crash) await this.crashExit(mode, pos, exit.crash);
        else await this.sellPosition(mode, pos.mint, 1, `stop-loss hit (${pct(exit.stop.change)}), live price`, { auto: true, kind: 'stop-loss' });
        return;
      }
      this.liveWait.set(key, this.now() + 5000);
      if (this.liveWait.size > 200) this.liveWait.delete(this.liveWait.keys().next().value);
    } finally {
      this.exitBusy.delete(key);
    }
  }

  /** Sells a crashed coin at once and trips its trader's circuit breaker. */
  async crashExit(mode, pos, crash) {
    await this.sellPosition(mode, pos.mint, 1, `🧯 rug shield: crash exit (${crash.why}; now ${pct(crash.fromCost)})`, { auto: true, kind: 'crash' });
    await this.rugBreaker(mode, pos.source, `${plainName(pos)} ${crash.why}`, pos.mint);
  }

  async checkExits() {
    const s = this.settings();
    const exitsOn = !(!s.stopLossPct && !s.takeProfitPct && !s.trailingStopPct && !s.ladderPct && !Number(s.crashExitPct) && !(Number(s.timeStopMin ?? 0) > 0)) || MODES.some((m) => this.positionsList(m).some((p) => this.exitRuleFor(p.source)));
    const waiting = MODES.some((m) => this.positionsList(m).some((p) => p.pendingCopySell)); // v4.9.8 copysellwait
    if ((!exitsOn && !waiting) || this.checkingExits) return;
    if (this.emergencyStop()) return; // 4e: no automatic exit during an emergency stop
    this.checkingExits = true;
    this.lastExitCheckAt = this.now();
    try {
      for (const mode of exitsOn ? MODES : []) {
        for (const pos of this.positionsList(mode)) {
          if (this.inFlight.has(`${mode}:${pos.mint}`) || this.sellBackoff(pos)) continue;
          const prevValue = pos.lastValueSol ?? null; // v4.9.0: the value at the previous check, for the crash exit
          const value = await this.positionValue(pos).catch(() => null);
          if (value == null || !(pos.costSol > 0)) continue;
          // v4.12.0: the live stop-loss is deciding this coin, or sold it while the price was asked.
          if (this.exitBusy.has(`${mode}:${pos.mint}`) || this.book(mode)[pos.mint] !== pos) continue;
          // v4.9.0 crash exit: a sudden fall (a rug, or one that happened while the computer slept) sells at
          // once and trips the trader's circuit breaker, whatever the stop-loss says.
          const crash = crashed(pos, value, prevValue, s);
          if (crash) {
            await this.crashExit(mode, pos, crash);
            continue;
          }
          // The rule (shared with the emergency stop's resume summary): emergency.js exitDecision.
          const d = exitDecision(pos, value, this.exitSettings(pos, s), { trailArm: TRAIL_ARM, now: this.now() });
          if (!d) continue;
          const { change, fromPeak } = d;
          if (d.kind === 'stop-loss') {
            await this.sellPosition(mode, pos.mint, 1, `stop-loss hit (${pct(change)})`, { auto: true, kind: 'stop-loss' });
          } else if (d.kind === 'take-profit') {
            await this.sellPosition(mode, pos.mint, 1, `take-profit hit (${pct(change)})`, { auto: true, kind: 'take-profit' });
          } else if (d.kind === 'ladder') {
            // Take-profit ladder: lock in part of the win once (half, or the laddersize %), let the rest ride.
            const share = d.fraction === 0.5 ? 'half' : `${Math.round(d.fraction * 100)}%`;
            const r = await this.sellPosition(mode, pos.mint, d.fraction, `take-profit ladder: sold ${share} at ${pct(change)}`, { auto: true, kind: 'ladder' });
            const left = this.book(mode)[pos.mint];
            if (r && left) {
              left.ladderDone = true;
              this.store.save();
            }
          } else if (d.kind === 'trailing') {
            await this.sellPosition(mode, pos.mint, 1, `trailing stop: fell ${pct(fromPeak)} from its peak (${pct(pos.peakSol / pos.costSol - 1)}); now ${pct(change)}`, { auto: true, kind: 'trailing' });
          } else if (d.kind === 'time-stop') {
            // v4.9.8 time stop: a coin that went nowhere in timeStopMin minutes.
            const need = Number(s.timeStopPct ?? 0);
            const goal = need > 0 ? `not up ${need}%` : need === 0 ? 'not in profit' : `down more than ${-need}%`;
            await this.sellPosition(mode, pos.mint, 1, `time stop: ${Number(s.timeStopMin)} min and ${goal} (now ${pct(change)})`, { auto: true, kind: 'time-stop' });
          }
        }
      }
      if (waiting) await this.runPendingCopySells();
    } finally {
      this.checkingExits = false;
    }
  }

  /**
   * v4.9.0 circuit breaker: `owner` just had a rug (a crash exit, or a coin closed at a rug-size loss).
   * Pauses its buys at once (saved before anything else), tells you, and if "sell the trader's other coins"
   * is on, sells every other open coin copied from it. Never runs twice at once for one trader, so the
   * sales it makes (which may close at a loss too) can't start it again.
   */
  async rugBreaker(mode, owner, why, exceptMint = null) {
    const s = this.settings();
    if (!(Number(s.rugPauseLossPct ?? 0) > 0) && !(Number(s.crashExitPct ?? 0) > 0)) return;
    const w = this.state.wallets[owner];
    if (!w || this.rugBreaking.has(owner)) return;
    this.rugBreaking.add(owner);
    try {
      const wasRugPaused = w.paused && w.pausedWhy === 'rug';
      if (!w.paused) w.pausedAt = this.now();
      w.paused = true;
      w.pausedWhy = 'rug';
      w.rugAt = this.now();
      w.rugWhy = String(why).slice(0, 160);
      this.store.save();
      const others = Number(s.rugSellOthers ?? 0) ? this.positionsList(mode).filter((p) => p.source === owner && p.mint !== exceptMint) : [];
      if (!wasRugPaused || others.length) {
        this.log.warn(`Rug shield: paused ${w.name} (${why})${others.length ? `; selling its ${others.length} other coin(s)` : ''}`);
        await this.notify(
          [
            `🧯 <b>Rug shield: stopped copying ${esc(w.name)}</b> · ${modeLabel(mode)}`,
            `${esc(why)}.`,
            others.length ? `Selling its ${others.length} other open coin${others.length === 1 ? '' : 's'} now: a group that rugs one coin usually rugs the others next.` : null,
            `Its buys are not copied until you turn it back on (Wallets in the app, or <code>/resume ${esc(w.name)}</code>).`,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
      for (const p of others) {
        await this.sellPosition(mode, p.mint, 1, `🧯 rug shield: ${w.name} just had a rug (${String(why).slice(0, 80)})`, { auto: true, kind: 'rug-contagion' }).catch((e) => this.log.error(`rug shield sale: ${e.message}`));
      }
    } finally {
      this.rugBreaking.delete(owner);
    }
  }

  /**
   * v4.9.0: every 30 s. A longer gap between two ticks means the computer slept (or the bot froze): the
   * open coins weren't watched. Says so, and checks every coin at once (the crash exit compares with the
   * value from before the sleep).
   */
  async watchClock() {
    const now = this.now();
    const last = this.lastClockAt ?? now;
    this.lastClockAt = now;
    const gap = now - last;
    if (!(gap >= SLEEP_GAP_MS)) return;
    this.sleepGap = { from: last, to: now, ms: gap };
    const open = MODES.reduce((n, m) => n + this.positionsList(m).length, 0);
    const mins = Math.round(gap / 60_000);
    const dur = mins >= 120 ? `${(mins / 60).toFixed(1)} hours` : `${mins} minutes`;
    this.log.warn(`The computer was asleep (or the bot was frozen) for ${dur}`);
    await this.notify(
      `💤 <b>This computer was asleep</b> (or the bot was frozen) for ${dur}. ${open ? `Your ${open} open coin${open === 1 ? ' was' : 's were'} not watched meanwhile; I'm checking ${open === 1 ? 'it' : 'them'} now.` : 'No coins were open.'} Trades made while it slept are not copied.\nTip: Windows Settings → System → Power → sleep "When plugged in": Never, and don't close the laptop lid.`,
    );
    if (open) await this.checkExits();
  }

  /** Raw total supply of a coin (for the insider-bag check, when it is on), remembered; null if unknown. */
  async tokenSupply(mint) {
    if (this.supplyCache.has(mint)) return this.supplyCache.get(mint);
    let v = null;
    try {
      v = await this.rpc.getTokenSupply(mint);
    } catch {
      v = null;
    }
    if (v != null) {
      this.supplyCache.set(mint, v);
      if (this.supplyCache.size > 2000) this.supplyCache.delete(this.supplyCache.keys().next().value);
    }
    return v;
  }

  /** Catches sells we missed (bot was offline, connection hiccup): if the trader no longer holds the token, we sell too. */
  async reconcile() {
    if (this.reconciling) return;
    this.reconciling = true;
    this.lastReconcileAt = this.now();
    try {
      for (const mode of MODES) {
        for (const pos of this.positionsList(mode)) {
          if (this.now() - pos.openedAt < 90_000 || !this.state.wallets[pos.source]) continue;
          if (this.inFlight.has(`${mode}:${pos.mint}`) || this.sellBackoff(pos)) continue;
          // v4.9.8: with copysells 0 a missed sell isn't copied either; once seen, the coin isn't read again.
          const ignoreAll = this.sellRuleIgnores(1);
          if (ignoreAll && pos.trader?.missed) continue;
          if (pos.pendingCopySell?.fraction >= 1) continue; // v4.9.8: already waiting to sell everything
          let bal;
          try {
            bal = await this.rpc.getTokenBalance(pos.source, pos.mint);
          } catch {
            continue;
          }
          if (bal.amount === 0n) {
            // The trader's whole bag is gone: like their last sell, copied unless copysells is 0.
            if (ignoreAll) {
              if (pos.trader) {
                pos.trader.out = true;
                pos.trader.missed = true; // their price isn't known (vs view: "the bot missed their sell")
              }
              this.store.save();
              await this.noteIgnoredSell(mode, pos, `${this.walletName(pos.source)} no longer holds it (sold while the bot wasn't looking)`, ignoreAll);
              continue;
            }
            // v4.9.8 copysellwait: a coin younger than the wait keeps it, like a copied sell.
            if (await this.deferCopySell(mode, pos, pos.source, null, null)) continue;
            await this.sellPosition(mode, pos.mint, 1, `${this.walletName(pos.source)} no longer holds it (sold while the bot wasn't looking)`, { auto: true, kind: 'missed-sell' });
          }
        }
      }
    } finally {
      this.reconciling = false;
    }
  }

  async refreshSolPrice() {
    const out = await this.jupiter.quoteOut(SOL_MINT, USDC_MINT, 1_000_000_000n);
    const price = Number(out) / 1e6;
    // A missing or nonsensical answer leaves the old price (and its age) as it was: it never counts as fresh.
    if (!Number.isFinite(price) || price <= 0) throw new Error(`unusable SOL price answer (${String(out).slice(0, 40)})`);
    this.solPriceUsd = price;
    this.solPriceAt = this.now();
  }

  /** Step 4b: the SOL price is known and was refreshed within SOL_PRICE_MAX_AGE_MS. */
  solPriceFresh() {
    return Number.isFinite(this.solPriceUsd) && this.solPriceUsd > 0 && this.solPriceAt != null && this.now() - this.solPriceAt <= SOL_PRICE_MAX_AGE_MS;
  }

  async refreshBalance() {
    if (!this.keypair) return;
    this.solBalance = await this.rpc.getBalanceLamports(this.keypair.address);
  }

  // ---------------------------------------------------------------- bookkeeping

  today() {
    return this.dayOf(this.now());
  }

  /** The calendar day (YYYY-MM-DD) of a moment, in the configured time zone. */
  dayOf(ms) {
    // One formatter, made once: the app asks for today's numbers every few seconds.
    if (this.dayFmtZone !== this.timezone) {
      this.dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: this.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
      this.dayFmtZone = this.timezone;
    }
    return this.dayFmt.format(new Date(ms));
  }

  /** The hour (0–23) right now, in the configured time zone. */
  localHour() {
    return Number(new Intl.DateTimeFormat('en-GB', { timeZone: this.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(this.now())));
  }

  /** Everything that happened today, in numbers (for the evening summary, /today and the AI). */
  todayReport(mode = this.mode) {
    const today = this.today();
    const trades = this.state.history.filter((h) => h.mode === mode && this.dayOf(h.t) === today);
    const sells = trades.filter((h) => h.side === 'sell');
    const byWallet = {};
    for (const h of sells) {
      const w = (byWallet[h.source] ??= { name: this.walletName(h.source), pnlSol: 0, sells: 0 });
      w.pnlSol += h.pnlSol ?? 0;
      w.sells++;
    }
    const ranked = Object.values(byWallet).sort((a, b) => b.pnlSol - a.pnlSol);
    // Today's skips come from the day's own counter, not from the skip list: that list keeps only the
    // newest 100 entries, so on a busy day it would cut the total short (fixed 10 Dec).
    const { count: skipped, reasons: skipReasons } = this.skipsToday(mode);
    return {
      mode,
      date: today,
      buys: trades.filter((h) => h.side === 'buy').length,
      sells: sells.length,
      closedPnlSol: sells.reduce((s, h) => s + (h.pnlSol ?? 0), 0),
      winners: sells.filter((h) => (h.pnlSol ?? 0) > 0).length,
      skipped,
      skipReasons: { ...skipReasons },
      spentSol: this.daily().spent[mode],
      open: this.positionsList(mode).length,
      lossLimitHit: (this.settings().dailyLossLimitSol ?? 0) > 0 && -this.daily().pnl[mode] >= this.settings().dailyLossLimitSol - 1e-9,
      losingWallets: this.losingWallets(mode).map((w) => w.name),
      best: ranked[0] ?? null,
      worst: ranked.length > 1 ? ranked.at(-1) : null,
    };
  }

  todayText(mode = this.mode) {
    const r = this.todayReport(mode);
    const lines = [`<b>🌙 Today</b> · ${modeLabel(mode)}`];
    if (!r.buys && !r.sells && !r.skipped) {
      lines.push(Object.keys(this.state.wallets).length ? 'A quiet day: none of your traders made a trade I could copy.' : "You're not copying anyone yet. Paste a wallet address to start.");
    } else {
      lines.push(`Copied ${r.buys} buy${r.buys === 1 ? '' : 's'} and ${r.sells} sell${r.sells === 1 ? '' : 's'}${r.skipped ? ` · skipped ${r.skipped} on purpose` : ''}`);
      if (r.sells) lines.push(`Closed profit today: <b>${fmtSigned(r.closedPnlSol)} SOL</b>${this.solPriceUsd ? ` (≈ $${(r.closedPnlSol * this.solPriceUsd).toFixed(2)})` : ''} · ${r.winners}/${r.sells} sells in profit`);
      if (r.best) lines.push(`Best trader today: <b>${esc(r.best.name)}</b> (${fmtSigned(r.best.pnlSol)} SOL)`);
      if (r.worst && r.worst.pnlSol < 0) lines.push(`Worst: <b>${esc(r.worst.name)}</b> (${fmtSigned(r.worst.pnlSol)} SOL)`);
      const why = Object.entries(r.skipReasons).map(([k, n]) => `${n}× ${k}`).join(', ');
      if (why) lines.push(`Skipped because: ${why}`);
    }
    lines.push(`Open positions: ${r.open} · spent today: ${fmtSol(r.spentSol)} SOL`);
    for (const w of this.losingWallets(mode)) {
      lines.push(`⚠️ Think about removing <b>${esc(w.name)}</b>: copying them lost ${w.losses} of ${w.closed} trades (${fmtSigned(w.realizedSol)} SOL so far).`);
    }
    return lines.join('\n');
  }

  /** Copied wallets that keep losing: at least 5 closed trades, under 35% winners, and a loss overall. */
  losingWallets(mode = this.mode) {
    const out = [];
    for (const [addr, w] of Object.entries(this.state.wallets)) {
      const sc = this.state.walletStats[mode]?.[addr];
      const closed = sc ? sc.wins + sc.losses : 0;
      if (closed >= 5 && sc.realizedSol < 0 && sc.wins / closed < 0.35) out.push({ address: addr, name: w.name, closed, losses: sc.losses, realizedSol: sc.realizedSol });
    }
    return out;
  }

  /** Sends the evening summary once a day, at the configured hour (local time). */
  async maybeSendSummary() {
    if (this.summaryHour == null || this.summaryHour < 0) return;
    if (this.localHour() !== this.summaryHour) return;
    await this.notifyOnce('summary', this.todayText());
  }

  /** v4.13.0: what the bot's copies made from `from` until now: coins sold, won and lost, and each trader's total. */
  nightReport(from, mode = this.mode) {
    const trades = this.state.history.filter((h) => h.mode === mode && h.t >= from && h.t <= this.now());
    const coins = new Map(); // a coin sold in parts counts once
    const traders = new Map();
    for (const h of trades) {
      if (h.side !== 'sell') continue;
      const key = `${h.source}|${h.mint}`;
      coins.set(key, (coins.get(key) ?? 0) + (h.pnlSol ?? 0));
      const w = traders.get(h.source) ?? traders.set(h.source, { name: this.walletName(h.source), pnlSol: 0 }).get(h.source);
      w.pnlSol += h.pnlSol ?? 0;
    }
    const pnl = [...coins.values()];
    const ranked = [...traders.values()].sort((a, b) => b.pnlSol - a.pnlSol);
    return {
      mode,
      from,
      buys: trades.filter((h) => h.side === 'buy').length,
      sold: pnl.length,
      won: pnl.filter((x) => x > 0).length,
      lost: pnl.filter((x) => x <= 0).length,
      pnlSol: pnl.reduce((a, b) => a + b, 0),
      open: this.positionsList(mode).length,
      best: ranked[0] ?? null,
      worst: ranked.length > 1 ? ranked.at(-1) : null,
    };
  }

  nightText(from, mode = this.mode) {
    const r = this.nightReport(from, mode);
    const at = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: this.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
    const lines = [`<b>🌅 Morning report</b> · ${modeLabel(mode)}`, `From ${at(from)} to ${at(this.now())}`];
    if (!r.buys && !r.sold) lines.push('A quiet night: nothing was copied or sold.');
    else {
      if (r.sold) {
        lines.push(`Total: <b>${fmtSigned(r.pnlSol)} SOL</b>${this.solPriceUsd ? ` (≈ $${(r.pnlSol * this.solPriceUsd).toFixed(2)})` : ''}`);
        lines.push(`Won ${r.won} · lost ${r.lost}`);
        lines.push(`${r.worst ? 'Best trader' : 'Only trader'}: <b>${esc(r.best.name)}</b> (${fmtSigned(r.best.pnlSol)} SOL)`);
        if (r.worst) lines.push(`Worst trader: <b>${esc(r.worst.name)}</b> (${fmtSigned(r.worst.pnlSol)} SOL)`);
      } else lines.push('No coin was sold.');
      lines.push(`Coins bought: ${r.buys}`);
    }
    lines.push(`Still open: ${r.open}`);
    return lines.join('\n');
  }

  /**
   * v4.13.0: the morning report, once a day at the "morning" hour. If the PC was off or asleep then, it goes out
   * as soon as the bot is back, up to 6 hours late on the same day. It covers the 12 hours before the hour (and until now).
   */
  async maybeSendMorning() {
    const hour = Number(this.settings().morningHour ?? 0);
    if (!(hour >= 1 && hour <= 23)) return;
    const late = this.localHour() - hour;
    if (late < 0 || late > 5) return;
    const min = Number(new Intl.DateTimeFormat('en-GB', { timeZone: this.timezone, minute: '2-digit' }).format(new Date(this.now())));
    const due = Math.floor(this.now() / 60_000) * 60_000 - (late * 60 + min) * 60_000;
    await this.notifyOnce('morning', this.nightText(due - 12 * 3_600_000));
  }

  /** The group a skip is counted in for the evening summary. */
  static skipGroup(reason) {
    return /rug shield/.test(reason ?? '') ? 'rug shield' : /first-entry rule/.test(reason ?? '') ? 'first-entry rule' : /^📈 already up/.test(reason ?? '') ? 'already up' : /scam filter/.test(reason ?? '') ? 'scam filter' : /higher than what they paid/.test(reason ?? '') ? 'price ran away' : /below what they paid/.test(reason ?? '') ? 'price falling' : /^coin type:/.test(reason ?? '') ? 'coin type' : /^pool coin:/.test(reason ?? '') ? 'pool coin' : /^market cap:/.test(reason ?? '') ? 'market cap' : /^price spike:/.test(reason ?? '') ? 'price spike' : 'other';
  }

  /**
   * Today's skip count per mode, kept in the day's record (reset with the day). When it is missing (a
   * new day, a day saved before this counter existed) or damaged, it starts from today's entries in the
   * skip list, as the summary counted before; from then on every recorded skip adds one.
   */
  skipsToday(mode) {
    const d = this.daily();
    if (!d.skipped || typeof d.skipped !== 'object' || Array.isArray(d.skipped)) d.skipped = {};
    const e = d.skipped[mode];
    const count = (n) => Number.isInteger(n) && n >= 0;
    const valid = e && typeof e === 'object' && count(e.count) && e.reasons && typeof e.reasons === 'object' && !Array.isArray(e.reasons) && Object.values(e.reasons).every(count);
    if (!valid) {
      const today = this.today();
      const reasons = {};
      let n = 0;
      for (const k of this.state.skips ?? []) {
        if (k?.mode !== mode || this.dayOf(k.t) !== today) continue;
        n++;
        const g = CopyTrader.skipGroup(k.reason);
        reasons[g] = (reasons[g] ?? 0) + 1;
      }
      d.skipped[mode] = { count: n, reasons };
    }
    return d.skipped[mode];
  }

  /** Adds one skip to today's count (called with every skip record, before the record is added). */
  countSkipToday(mode, reason) {
    const s = this.skipsToday(mode);
    s.count++;
    const g = CopyTrader.skipGroup(reason);
    s.reasons[g] = (s.reasons[g] ?? 0) + 1;
  }

  daily() {
    const d = this.state.daily;
    const today = this.today();
    if (d.date !== today) {
      if (d.date) this.store.backup?.(today);
      d.date = today;
      d.spent = { practice: 0, live: 0 };
      d.pnl = { practice: 0, live: 0 };
      d.notified = {};
      delete d.skipped; // today's skip counts start from today's entries in the skip list (normally none)
    }
    d.pnl ??= { practice: 0, live: 0 }; // older saved state
    return d;
  }

  async notifyOnce(key, text) {
    const d = this.daily();
    if (d.notified[key]) return;
    d.notified[key] = true;
    this.store.save();
    await this.notify(text);
  }

  // ---------------------------------------------------------------- bot vs trader

  /** Positions opened before v4.7 get what can be worked out: what they cost, and the trader's price from the entry gap. */
  prepareTraderTracking() {
    for (const mode of MODES) {
      if (mode === 'live') continue; // R1.3: live records stay exactly as saved while the live lock is on
      for (const pos of Object.values(this.book(mode))) {
        if (pos.boughtSol == null) {
          const buy = [...this.state.history].reverse().find((h) => h.side === 'buy' && h.mode === mode && h.mint === pos.mint);
          pos.boughtSol = buy?.sol ?? pos.costSol;
        }
        if (!pos.trader && pos.entryGapPct != null && Number(pos.amount) > 0 && pos.costSol > 0) {
          // Their own earlier partial sells were not recorded, so this one is only roughly right.
          pos.trader = { buyPrice: pos.costSol / Number(pos.amount) / (1 + pos.entryGapPct / 100), buyAmount: '0', soldAmount: '0', soldSol: 0, out: false, late: true };
        }
      }
    }
  }

  /** The trader bought: if we already hold the coin from them, their average price changes; a finished coin of theirs starts over. */
  noteTraderBuy(owner, ev) {
    for (const mode of MODES) {
      const pos = this.book(mode)[ev.mint];
      if (pos?.source === owner && pos.trader) {
        const t = pos.trader;
        const had = Number(t.buyAmount);
        if (t.buyPrice != null && had > 0) {
          t.buyPrice = ev.sizeSol != null && ev.amount > 0n ? (t.buyPrice * had + ev.sizeSol) / (had + Number(ev.amount)) : null;
          t.buyAmount = (BigInt(t.buyAmount) + ev.amount).toString();
        }
        t.out = false;
        delete t.missed; // v4.9.8: they hold it again
      }
      for (const trip of this.state.trips?.[mode] ?? []) if (trip.track && trip.mint === ev.mint && trip.source === owner) trip.track = false;
    }
  }

  /** A coin the bot has finished: keeps our result next to the trader's own (filled in later if they still hold it). */
  recordTrip(mode, pos, reason, kind) {
    const trips = (this.state.trips ??= { practice: [], live: [] });
    const list = (trips[mode] ??= []);
    const trader = pos.trader ? { ...pos.trader } : null;
    list.push({
      mint: pos.mint,
      symbol: pos.symbol ?? null,
      source: pos.source,
      openedAt: pos.openedAt,
      closedAt: this.now(),
      boughtSol: pos.boughtSol ?? pos.costSol,
      pnlSol: pos.realizedSol ?? 0,
      reason,
      kind,
      entryGapPct: pos.entryGapPct ?? null,
      trader,
      // Keep listening for the trader's sells of this coin when we left before they did (not
      // after a missed sell: they are already out, at a price we never saw).
      track: !!trader && !trader.out && trader.buyPrice != null && !/no longer holds/.test(reason),
    });
    if (list.length > 100) list.splice(0, list.length - 100);
  }

  /** The trader sold a coin we already left: finish the comparison, and tell the owner whether leaving early helped. */
  async noteLateTraderSell(mode, owner, ev) {
    const list = this.state.trips?.[mode] ?? [];
    let trip = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const x = list[i];
      if (x.mint === ev.mint && x.source === owner) {
        if (x.track && this.now() - x.closedAt < 7 * 86_400_000) trip = x;
        break;
      }
    }
    if (!trip) return;
    addTraderSell(trip.trader, ev, this.now());
    if (trip.trader.out) trip.track = false;
    this.store.save();
    if (!trip.trader.out || trip.kind === 'copied') return;
    const v = tripView(trip, this.walletName(owner));
    if (v.traderPct == null) return;
    const ours = trip.kind === 'you' ? 'You sold it yourself earlier' : `The bot sold earlier (${v.tag === 'STOP' ? 'stop-loss' : v.tag === 'TRAIL' ? 'trailing stop' : v.tag === 'TP' ? 'take-profit' : v.tag === 'TIME' ? 'time stop' : 'automatic exit'})`;
    await this.notify(
      [
        `🆚 <b>${tokenName(trip)}</b> · ${modeLabel(mode)}`,
        `<b>${esc(this.walletName(owner))}</b> has now sold it too: <b>${pct(v.traderPct)}</b> for them.`,
        `${ours} at <b>${pct(v.botPct)}</b>, so ${v.verdict}.`,
      ].join('\n'),
    );
  }

  /** Tells listeners (Trader Intelligence) about something; a listener's failure never reaches trading. */
  emitSafe(name, data) {
    try {
      this.emit(name, data);
    } catch (e) {
      this.log.warn(`${name} listener: ${e.message}`);
    }
  }

  pushHistory(entry) {
    this.state.history.push({ t: this.now(), ...entry });
    this.emitSafe('trade', { ...this.state.history.at(-1) });
    if (this.state.history.length > 300) this.state.history.splice(0, this.state.history.length - 300);
  }

  /** Can the bot switch to live mode? Reads the real wallet balance. */
  async liveCheck() {
    if (!this.keypair) return { ok: false, reason: 'No bot wallet loaded.' };
    const s = this.settings();
    const lamports = await this.rpc.getBalanceLamports(this.keypair.address);
    this.solBalance = lamports;
    const balanceSol = Number(lamports) / LAMPORTS_PER_SOL;
    const neededSol = s.buySol + s.solReserve;
    return { ok: balanceSol >= neededSol, balanceSol, neededSol, address: this.keypair.address };
  }

  setMode(mode) {
    const refused = liveSwitchRefusal(mode); // R1.3 live lock: first, before anything changes
    if (refused) throw Object.assign(new Error(refused), { liveLocked: true });
    this.state.mode = mode;
    this.store.save();
  }

  setPaused(paused) {
    this.state.paused = paused;
    this.store.save();
  }
}
