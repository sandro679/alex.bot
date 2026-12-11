// Trader Intelligence: the service. It records what the bot already sees (the copied traders' own
// swaps and the bot's practice copies) into data/ti/, and builds the leaderboard from it.
// Information only, practice only: it gets read-only views of the bot (getTraders,
// getBotPositions, quote) and has no way to buy, sell, change a buy size, a copied wallet, a pause,
// a setting or the mode. A failure here is logged and never reaches trading.

import fs from 'node:fs';
import path from 'node:path';
import { Ledger, coverage, BEAT_MS } from './ledger.js';
import { traderMetrics, openHoldings } from './metrics.js';
import { leaderboard } from './rank.js';
import { dayKey } from './time.js';
import { txCosts } from '../accounting.js';

const DAY = 86_400_000;
export const WINDOW_DAYS = 30;
const REFRESH_MS = 10 * 60_000; // a view younger than this is served as is
const QUOTE_TTL_MS = 10 * 60_000;
const MAX_QUOTES = 40; // sell quotes per refresh, the largest held coins first (the rest: unavailable)
export const NOTE = 'Information only: rankings and alerts never change buy sizes, copied wallets or the mode, and never enable live trading. Observed = the trader\'s own trades on chain. Simulated = the bot\'s practice copies of that trader. They are never added together.';

export class TraderIntel {
  constructor({ dir, now = () => Date.now(), tz = 'Asia/Tbilisi', log = console, getTraders = () => [], getBotPositions = () => [], quote = null, isWatching = () => true }) {
    this.dir = dir;
    this.now = now;
    this.tz = tz;
    this.log = log;
    this.getTraders = getTraders;
    this.getBotPositions = getBotPositions;
    this.quote = quote;
    this.isWatching = isWatching;
    this.ledger = new Ledger(dir, { now, log });
    this.quoteCache = new Map(); // `${mint}:${amount}` -> { at, sol }
    this.last = null;
    this.timers = [];
    this.refreshing = null;
  }

  // ------------------------------------------------------------ recording (never throws)

  /** A copied trader's swap(s) in one transaction (from the trader's 'traderSwap' event). */
  recordSwap({ owner, signature, tx, events, tradeAt, receivedAt }) {
    try {
      const costs = txCosts(tx, owner);
      const t = Number.isFinite(tradeAt) ? tradeAt : Number.isFinite(receivedAt) ? receivedAt : this.now();
      events.forEach((ev, i) => {
        this.ledger.append({ k: 'swap', t, w: owner, sig: signature, side: ev.side, mint: ev.mint, amt: ev.amount, sol: ev.sizeSol ?? null, fee: i ? 0 : costs.fee, tip: i ? 0 : costs.tip });
      });
    } catch (e) {
      this.log.warn?.(`Trader Intelligence: could not record a swap (${e.message})`);
    }
  }

  /** One of the bot's own trades (the trader's 'trade' event); only practice copies are recorded. */
  recordBot(e) {
    try {
      if (e?.mode !== 'practice' || !e.source) return;
      const row = { k: 'bot', t: Number.isFinite(e.t) ? e.t : this.now(), w: e.source, side: e.side, mint: e.mint, sol: e.sol };
      if (e.side === 'sell') row.pnl = e.pnlSol;
      else Object.assign(row, { gap: e.gapPct ?? null, lag: e.lagSec ?? null });
      this.ledger.append(row);
    } catch (err) {
      this.log.warn?.(`Trader Intelligence: could not record a practice trade (${err.message})`);
    }
  }

  /** "The bot was watching": written every 2 minutes while the live feed is connected. */
  beat() {
    try {
      if (this.isWatching()) this.ledger.append({ k: 'beat', t: this.now() });
    } catch {
      // a beat that isn't written is a gap, which is reported as such
    }
  }

  start() {
    const safe = (fn) => () => Promise.resolve().then(fn).catch((e) => this.log.warn?.(`Trader Intelligence: ${e.message}`));
    this.beat();
    this.timers.push(setInterval(() => this.beat(), BEAT_MS));
    this.timers.push(setInterval(safe(() => this.refresh({ force: true })), 30 * 60_000));
    this.timers.push(setInterval(safe(() => this.ledger.prune()), DAY));
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  // ------------------------------------------------------------ reading

  ranksFile() {
    return path.join(this.dir, 'ranks.jsonl');
  }

  /** The daily rank records, oldest first (a line that can't be read is skipped). */
  rankRecords() {
    let text = '';
    try {
      text = fs.readFileSync(this.ranksFile(), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      try {
        const r = line.trim() ? JSON.parse(line) : null;
        if (r && typeof r.day === 'string' && Array.isArray(r.ranks)) out.push(r);
      } catch {
        // skipped
      }
    }
    return out;
  }

  async valueHoldings(holdings) {
    const quotes = new Map();
    let asked = 0;
    for (const h of holdings) {
      const key = `${h.mint}:${h.amount}`;
      const hit = this.quoteCache.get(key);
      if (hit && this.now() - hit.at < QUOTE_TTL_MS) {
        quotes.set(h.mint, hit.sol);
        continue;
      }
      if (!this.quote || asked >= MAX_QUOTES) {
        quotes.set(h.mint, null);
        continue;
      }
      asked++;
      let sol = null;
      try {
        const v = Number(await this.quote(h.mint, h.amount));
        sol = Number.isFinite(v) && v >= 0 ? v : null;
      } catch {
        sol = null;
      }
      this.quoteCache.set(key, { at: this.now(), sol });
      quotes.set(h.mint, sol);
    }
    for (const [k, v] of this.quoteCache) if (this.now() - v.at >= QUOTE_TTL_MS) this.quoteCache.delete(k);
    return quotes;
  }

  /**
   * Figures for every copied trader over (from, to] (default: the last 30 days).
   * Unrealized at the start of the period comes from the daily record of that day, when watching
   * began before it; otherwise the period's net is marked incomplete.
   */
  async metricsFor({ from, to, rows, records }) {
    const beats = rows.filter((r) => r.k === 'beat').map((r) => r.t);
    const firstBeat = beats.length ? beats[0] : to;
    const startRec = [...records].reverse().find((r) => r.day <= dayKey(from, this.tz));
    const out = [];
    const all = [...this.getTraders()].sort((a, b) => String(a.wallet).localeCompare(String(b.wallet)));
    // The largest held coins across all traders get the quotes first.
    const held = all.flatMap((t) => openHoldings(rows, t.wallet, to).map((h) => ({ ...h, wallet: t.wallet }))).sort((a, b) => b.costSol - a.costSol);
    const quotes = await this.valueHoldings(held);
    for (const t of all) {
      const trackingStart = Math.max(firstBeat, Number.isFinite(t.addedAt) ? t.addedAt : 0);
      const started = trackingStart >= from; // nothing was held before watching began
      const u = startRec?.u?.[t.wallet];
      const m = traderMetrics({
        wallet: t.wallet,
        rows,
        from,
        to,
        quotes,
        bot: { positions: this.getBotPositions(t.wallet) },
        tz: this.tz,
        trackingStart,
        uStart: started ? 0 : u?.obs ?? 0,
        simUStart: started ? 0 : u?.sim ?? 0,
        startKnown: started || u != null,
      });
      const cov = coverage(beats, Math.max(from, trackingStart), to);
      out.push({ ...m, name: t.name ?? null, coverage: cov.share, gaps: cov.gaps });
    }
    return out;
  }

  /** The leaderboard view (cached for 10 minutes unless forced). */
  async refresh({ force = false } = {}) {
    if (!force && this.last && this.now() - this.last.at < REFRESH_MS) return this.last;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.build().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async build() {
    const to = this.now();
    const from = to - WINDOW_DAYS * DAY;
    const { rows, bad } = this.ledger.read(from - 70 * DAY, to); // the whole kept ledger: older buys give the cost of later sales
    const records = this.rankRecords();
    const traders = await this.metricsFor({ from, to, rows, records });
    const lb = leaderboard(traders);
    const today = dayKey(to, this.tz);
    // Rank change: against the latest record at least 6 days old (last week).
    const old = [...records].reverse().find((r) => r.day <= dayKey(to - 6 * DAY, this.tz));
    for (const r of lb.ranked) {
      const before = old?.ranks.find((x) => x.w === r.wallet);
      r.rankChange = before ? before.rank - r.rank : null;
    }
    if (records.at(-1)?.day !== today) {
      const rec = {
        day: today,
        at: to,
        ranks: lb.ranked.map((r) => ({ w: r.wallet, rank: r.rank, score: r.score })),
        u: Object.fromEntries(traders.map((t) => [t.wallet, { obs: t.observed.unrealizedSol, sim: t.simulated.unrealizedSol }])),
      };
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.appendFileSync(this.ranksFile(), `${JSON.stringify(rec)}\n`);
      } catch (e) {
        this.log.warn?.(`Trader Intelligence: could not save today's ranks (${e.message})`);
      }
    }
    this.last = { at: to, window: { from, to, days: WINDOW_DAYS }, ranked: lb.ranked, notRanked: lb.notRanked, unreadableLines: bad, droppedRows: this.ledger.dropped, note: NOTE };
    return this.last;
  }

  view() {
    return this.last;
  }
}
