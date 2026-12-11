// Trader Intelligence: the service. It records what the bot already sees (the copied traders' own
// swaps and the bot's practice copies) into data/ti/, and builds the leaderboard from it.
// Information only, practice only: it gets read-only views of the bot (getTraders,
// getBotPositions, quote) and has no way to buy, sell, change a buy size, a copied wallet, a pause,
// a setting or the mode. A failure here is logged and never reaches trading.

import fs from 'node:fs';
import path from 'node:path';
import { Ledger, coverage, BEAT_MS } from './ledger.js';
import { traderMetrics, openHoldings, median } from './metrics.js';
import { leaderboard } from './rank.js';
import { dayKey, weekStart, weekKey } from './time.js';
import { writeSnapshot, readSnapshot, listWeeks, recentSnapshots, weeklyConsistency, LATE_MS } from './weekly.js';
import { buildXlsx } from './xlsx.js';
import { exportSheets } from './export.js';
import { AlertBook, RULES } from './alerts.js';
import { portfolio, correlations } from './portfolio.js';
import { txCosts } from '../accounting.js';

const DAY = 86_400_000;
export const WINDOW_DAYS = 30;
const REFRESH_MS = 10 * 60_000; // a view younger than this is served as is
const QUOTE_TTL_MS = 10 * 60_000;
const KEEP_EXPORTS = 12;
const EXPORT_RE = /^alex-bot-ti-\d{4}-W\d{2}\.xlsx$/;
const MAX_QUOTES = 40; // sell quotes per refresh, the largest held coins first (the rest: unavailable)
export const PORTFOLIO_NOTE = 'Practice portfolio: the bot\'s own practice copies of all copied wallets together. Information only: it never changes copying, buy sizes or the mode.';
export const NOTE = 'Information only: rankings and alerts never change buy sizes, copied wallets or the mode, and never enable live trading. Observed = the trader\'s own trades on chain. Simulated = the bot\'s practice copies of that trader. They are never added together.';

export class TraderIntel {
  constructor({ dir, now = () => Date.now(), tz = 'Asia/Tbilisi', log = console, getTraders = () => [], getBotPositions = () => [], quote = null, isWatching = () => true, notify = null, notifyAlerts = null }) {
    this.dir = dir;
    this.now = now;
    this.tz = tz;
    this.log = log;
    this.getTraders = getTraders;
    this.getBotPositions = getBotPositions;
    this.quote = quote;
    this.isWatching = isWatching;
    this.notify = notify; // (snapshot) => void: the weekly summary, sent through the existing outbox
    this.notifyAlerts = notifyAlerts; // ({ alerts, more }) => void: new alerts, through the same outbox
    this.alerts = new AlertBook(path.join(dir, 'alerts.json'), { now, log });
    this.startedAt = now();
    this.ledger = new Ledger(dir, { now, log });
    this.quoteCache = new Map(); // `${mint}:${amount}` -> { at, sol }
    this.last = null;
    this.timers = [];
    this.refreshing = null;
    this.pending = []; // rows recorded during a copy, written once the copy path yields
  }

  // ------------------------------------------------------------ recording (never throws)

  /** A copied trader's swap(s) in one transaction (from the trader's 'traderSwap' event). */
  recordSwap({ owner, signature, tx, events, tradeAt, receivedAt }) {
    try {
      const costs = txCosts(tx, owner);
      const t = Number.isFinite(tradeAt) ? tradeAt : Number.isFinite(receivedAt) ? receivedAt : this.now();
      events.forEach((ev, i) => {
        this.queue({ k: 'swap', t, w: owner, sig: signature, side: ev.side, mint: ev.mint, amt: ev.amount, sol: ev.sizeSol ?? null, fee: i ? 0 : costs.fee, tip: i ? 0 : costs.tip });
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
      this.queue(row);
    } catch (err) {
      this.log.warn?.(`Trader Intelligence: could not record a practice trade (${err.message})`);
    }
  }

  /** Rows wait here and are written in order on the next turn: no disk work inside the copy path. */
  queue(row) {
    this.pending.push(row);
    if (this.pending.length === 1) setImmediate(() => this.flush());
  }

  flush() {
    const rows = this.pending;
    this.pending = [];
    for (const r of rows) this.ledger.append(r); // never throws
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
    this.timers.push(setInterval(safe(async () => (await this.refresh({ force: true }), await this.checkAlerts())), 30 * 60_000));
    this.timers.push(setInterval(safe(() => this.ledger.prune()), DAY));
    this.timers.push(setInterval(safe(() => this.weekly()), 10 * 60_000));
    safe(() => this.weekly())();
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.flush(); // nothing recorded is lost at shutdown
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
  async metricsFor({ from, to, rows, records, priced = true }) {
    const beats = rows.filter((r) => r.k === 'beat').map((r) => r.t);
    const firstBeat = beats.length ? beats[0] : to;
    const startRec = [...records].reverse().find((r) => r.day <= dayKey(from, this.tz));
    const out = [];
    const all = [...this.getTraders()].sort((a, b) => String(a.wallet).localeCompare(String(b.wallet)));
    // The largest held coins across all traders get the quotes first.
    const held = [];
    for (const t of all) {
      await yieldTurn();
      for (const h of openHoldings(rows, t.wallet, to)) held.push({ ...h, wallet: t.wallet });
    }
    held.sort((a, b) => b.costSol - a.costSol);
    const quotes = priced ? await this.valueHoldings(held) : new Map(); // not priced: unavailable, never today's price
    for (const t of all) {
      await yieldTurn(); // long ledgers: let copying run between traders
      const trackingStart = Math.max(firstBeat, Number.isFinite(t.addedAt) ? t.addedAt : 0);
      const started = trackingStart >= from; // nothing was held before watching began
      const u = startRec?.u?.[t.wallet];
      const m = traderMetrics({
        wallet: t.wallet,
        rows,
        from,
        to,
        quotes,
        bot: { positions: this.getBotPositions(t.wallet).map((p) => (priced ? p : { ...p, valueSol: null })) },
        tz: this.tz,
        trackingStart,
        uStart: started ? 0 : u?.obs ?? 0,
        simUStart: started ? 0 : u?.sim ?? 0,
        startKnown: started || Number.isFinite(u?.obs),
      });
      const cov = coverage(beats, Math.max(from, trackingStart), to);
      out.push({ ...m, name: t.name ?? null, trackingStart, coverage: cov.share, gaps: cov.gaps });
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
    const traders = withConsistency(await this.metricsFor({ from, to, rows, records }), recentSnapshots(this.dir));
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
    this.lastTraders = traders;
    this.last = { at: to, window: { from, to, days: WINDOW_DAYS }, ranked: lb.ranked, notRanked: lb.notRanked, unreadableLines: bad, droppedRows: this.ledger.dropped, note: NOTE };
    return this.last;
  }

  view() {
    return this.last;
  }

  // ------------------------------------------------------------ weekly snapshots

  /**
   * Freezes last week (Monday 00:00 local to the next Monday 00:00) into data/ti/weeks, once, after
   * the cut-off. Taken late (over an hour after the cut-off) it has no prices and no frozen rank:
   * today's prices are not last week's. A week the bot never watched gets no snapshot.
   * Returns the new snapshot (also handed to notify) or null.
   */
  async weekly() {
    const now = this.now();
    const to = weekStart(now, this.tz);
    const from = weekStart(to - 1, this.tz);
    const key = weekKey(from, this.tz);
    if (listWeeks(this.dir).includes(key)) return null;
    const { rows, bad } = this.ledger.read(to - 100 * DAY, to - 1);
    if (!rows.some((r) => r.k === 'beat' && r.t >= from)) return null;
    const late = now - to > LATE_MS;
    const snaps = recentSnapshots(this.dir).filter((x) => x.from >= from - 28 * DAY);
    const prev = snaps.at(-1)?.week === weekKey(from - 1, this.tz) ? snaps.at(-1) : null;
    // Unrealized at the start: last week's own end values when they were priced at the cut-off.
    const records = prev && !prev.late ? [{ day: dayKey(from, this.tz), u: prev.uEnd }] : this.rankRecords();
    const week = (await this.metricsFor({ from, to, rows, records, priced: !late })).filter((m) => m.trackingStart < to);
    let ranks = new Map();
    if (!late) {
      const month = withConsistency(await this.metricsFor({ from: to - WINDOW_DAYS * DAY, to, rows, records: this.rankRecords() }), snaps);
      ranks = new Map(leaderboard(month).ranked.map((r) => [r.wallet, r]));
    }
    const prevBy = new Map((prev?.traders ?? []).map((t) => [t.wallet, t]));
    const raised = this.alerts.list({ from, to });
    const diff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : null);
    const traders = week.map((m) => {
      const r = ranks.get(m.wallet);
      const p = prevBy.get(m.wallet);
      const net = m.observed.netSol;
      const past = snaps.map((x) => x.traders?.find((t) => t.wallet === m.wallet)?.observed?.netSol).filter(Number.isFinite);
      const avg = past.length ? past.reduce((a, b) => a + b, 0) / past.length : null;
      const o = m.observed;
      return {
        wallet: m.wallet,
        name: m.name,
        complete: m.gaps.length === 0 && m.trackingStart <= from,
        coverage: m.coverage,
        observed: { netSol: o.netSol, netComplete: o.netComplete, realizedSol: o.realizedSol, unrealizedSol: o.unrealizedSol, grossNetSol: o.grossNetSol, costDragSol: o.costDragSol, costDragPct: o.costDragPct, feesSol: o.feesSol, tipsSol: o.tipsSol, finished: o.finished, wins: o.wins, winRate: o.winRate, best: o.best, worst: o.worst, openPositions: o.openPositions, unavailable: o.unavailable },
        simulated: { netSol: m.simulated.netSol, netComplete: m.simulated.netComplete, realizedSol: m.simulated.realizedSol, unrealizedSol: m.simulated.unrealizedSol, buys: m.simulated.buys, sales: m.simulated.sales, entryGapMedianPct: m.simulated.entryGapMedianPct, copyLagMedianSec: m.simulated.copyLagMedianSec },
        risk: { maxDrawdownSol: m.risk.maxDrawdownSol, maxDrawdownPct: m.risk.maxDrawdownPct, worstDaySol: m.risk.worstDaySol },
        trades: m.activity.trades,
        rank: r?.rank ?? null,
        score: r?.score ?? null,
        rankChange: r && Number.isFinite(p?.rank) ? p.rank - r.rank : null,
        vsLastWeek: { netSol: diff(net, p?.observed?.netSol) },
        vs4WeekAvg: { avgSol: avg, weeks: past.length, diffSol: diff(net, avg) },
        alerts: raised.filter((a) => a.w === m.wallet).map(({ t, rule, label, values }) => ({ t, rule, label, values })),
      };
    });
    traders.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || String(a.wallet).localeCompare(String(b.wallet)));
    const body = JSON.parse(
      JSON.stringify({
        week: key,
        from,
        to,
        tz: this.tz,
        at: now,
        late,
        traders,
        botAlerts: raised.filter((a) => a.w == null).map(({ t, rule, label, values }) => ({ t, rule, label, values })),
        portfolio: portfolio({ rows, positions: this.botPositions(!late), from, to, tz: this.tz }),
        uEnd: Object.fromEntries(week.map((m) => [m.wallet, { obs: m.observed.unrealizedSol, sim: m.simulated.unrealizedSol }])),
        unreadableLines: bad,
        note: NOTE,
      }),
    );
    if (!writeSnapshot(this.dir, key, body).written) return null;
    try {
      this.notify?.(body);
    } catch (e) {
      this.log.warn?.(`Trader Intelligence: could not send the weekly summary (${e.message})`);
    }
    return body;
  }

  /** The seven-sheet workbook: saved as data/ti/exports/alex-bot-ti-YYYY-Www.xlsx (the last 12 kept) and returned. */
  async exportXlsx() {
    const view = await this.refresh();
    const now = this.now();
    const names = new Map(this.getTraders().map((t) => [t.wallet, t.name ?? '']));
    const weeks = listWeeks(this.dir).map((key) => ({ key, ...readSnapshot(this.dir, key) }));
    const { rows } = this.ledger.read(now - WINDOW_DAYS * DAY, now);
    const alerts = this.alerts.list({ from: now - 90 * DAY });
    const data = buildXlsx(exportSheets({ view, traders: this.lastTraders ?? [], weeks, rows, names, tz: this.tz, portfolio: await this.portfolioView(), alerts }));
    const name = `alex-bot-ti-${weekKey(now, this.tz)}.xlsx`;
    const dir = path.join(this.dir, 'exports');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `${name}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, path.join(dir, name));
      const all = fs.readdirSync(dir).filter((x) => EXPORT_RE.test(x)).sort();
      for (const old of all.slice(0, -KEEP_EXPORTS)) fs.rmSync(path.join(dir, old), { force: true });
    } catch (e) {
      this.log.warn?.(`Trader Intelligence: could not save the export (${e.message})`);
    }
    return { name, data };
  }

  // ------------------------------------------------------------ alerts and the portfolio

  /** The bot's open practice positions across all copied wallets (values dropped when not priced). */
  botPositions(priced = true) {
    return this.getTraders().flatMap((t) => this.getBotPositions(t.wallet).map((p) => ({ ...p, w: t.wallet, valueSol: priced ? p.valueSol : null })));
  }

  /**
   * Checks the alert rules against the latest figures. New alerts are recorded and (10 an hour)
   * handed to notifyAlerts. Information only: nothing here can change copying. Returns the new ones.
   */
  async checkAlerts() {
    const view = await this.refresh();
    const now = this.now();
    const { rows } = this.ledger.read(now - 100 * DAY, now);
    const lastWeek = readSnapshot(this.dir, weekKey(weekStart(now, this.tz) - 1, this.tz))?.snap;
    const ranks = new Map(view.ranked.map((r) => [r.wallet, r.rank]));
    const names = new Map(this.getTraders().map((t) => [t.wallet, t.name ?? null]));
    const measures = [];
    for (const t of this.lastTraders ?? []) {
      await yieldTurn();
      if (t.risk.provisional || !(t.coverage >= 0.8)) continue; // too little data: no alerts
      const w = t.wallet;
      const was = lastWeek?.traders?.find((x) => x.wallet === w)?.rank;
      const rank = ranks.get(w);
      measures.push({ w, rule: 'rankDrop', value: Number.isFinite(was) && Number.isFinite(rank) ? rank - was : null, detail: `rank ${was} → ${rank}` });
      measures.push({ w, rule: 'drawdown', value: t.risk.currentDrawdownPct });
      const lag = t.simulated.copyLagMedianSec;
      const cur = traderMetrics({ wallet: w, rows, from: now - 14 * DAY, to: now, tz: this.tz, copyLagSec: lag });
      const prev = traderMetrics({ wallet: w, rows, from: now - 28 * DAY, to: now - 14 * DAY, tz: this.tz, copyLagSec: lag });
      const enough = cur.observed.finished >= 5 && prev.observed.finished >= 5;
      measures.push({ w, rule: 'winRate', value: enough ? (prev.observed.winRate - cur.observed.winRate) * 100 : null });
      const fast = [cur.risk.tooFastShare, prev.risk.tooFastShare];
      measures.push({ w, rule: 'copyability', value: enough && fast.every(Number.isFinite) ? (fast[0] - fast[1]) * 100 : null });
      measures.push({ w, rule: 'costDrag', value: costDragRatio(rows, w, now, this.tz) });
      const last = t.activity.lastTradeAt;
      measures.push({ w, rule: 'inactive', value: Number.isFinite(last) ? (now - last) / DAY : null });
      measures.push({ w, rule: 'unpriced', value: t.observed.openCostSol > 0 ? (1 - t.observed.pricedShare) * 100 : 0 });
    }
    // Data gap: the whole bot, once it has been running for an hour.
    const lastBeat = rows.findLast((r) => r.k === 'beat')?.t ?? this.startedAt;
    measures.push({ w: null, rule: 'dataGap', value: now - this.startedAt >= 60 * 60_000 ? (now - Math.max(lastBeat, this.startedAt)) / 60_000 : null });
    const fired = this.alerts.update(measures).fired.map((a) => ({ ...a, name: a.w == null ? null : names.get(a.w) ?? null }));
    if (fired.length && this.notifyAlerts) {
      const { send, more } = this.alerts.budget(fired);
      try {
        this.notifyAlerts({ alerts: send, more });
      } catch (e) {
        this.log.warn?.(`Trader Intelligence: could not send alerts (${e.message})`);
      }
    }
    return fired;
  }

  /** Alerts for the dashboard: the active ones, the latest 50, and the rules (read-only thresholds). */
  alertsView() {
    const names = new Map(this.getTraders().map((t) => [t.wallet, t.name ?? null]));
    const named = (a) => ({ ...a, name: a.w == null ? null : names.get(a.w) ?? null });
    const all = this.alerts.list();
    return { active: all.filter((a) => a.cleared == null).map(named), recent: all.slice(0, 50).map(named), rules: RULES.map(({ id, label, fires, clears }) => ({ id, label, fires, clears })), note: NOTE };
  }

  /** The practice portfolio this week and over the last 4 weeks. */
  async portfolioView() {
    const now = this.now();
    const { rows } = this.ledger.read(now - 28 * DAY, now);
    const positions = this.botPositions();
    const snaps = recentSnapshots(this.dir);
    const names = Object.fromEntries(this.getTraders().map((t) => [t.wallet, t.name ?? null]));
    return {
      week: portfolio({ rows, positions, from: weekStart(now, this.tz), to: now, tz: this.tz }),
      month: portfolio({ rows, positions, from: now - 28 * DAY, to: now, tz: this.tz }),
      diversification: correlations(snaps),
      incompleteWeeks: snaps.slice(-4).filter((x) => x.late || x.traders?.some((t) => !t.complete)).map((x) => x.week),
      names,
      note: PORTFOLIO_NOTE,
    };
  }

  /** The saved weeks and one of them (the latest by default), for the dashboard. */
  weekView(key = null) {
    const weeks = listWeeks(this.dir);
    const k = key ?? weeks.at(-1) ?? null;
    const r = k && weeks.includes(k) ? readSnapshot(this.dir, k) : null;
    return { weeks, week: r?.snap ?? null, corrupt: !!r?.corrupt, note: NOTE };
  }
}

const yieldTurn = () => new Promise((r) => setImmediate(r));

/** The last 7 days' cost drag against the median of the daily cost drag over 30 days (null: too little data). */
function costDragRatio(rows, w, now, tz) {
  const swaps = rows.filter((r) => r.k === 'swap' && r.w === w && r.t > now - 30 * DAY && Number.isFinite(r.sol));
  const cost = (r) => (r.fee ?? 0) + (r.tip ?? 0);
  const days = new Map();
  for (const r of swaps) {
    const d = days.get(dayKey(r.t, tz)) ?? days.set(dayKey(r.t, tz), { cost: 0, vol: 0 }).get(dayKey(r.t, tz));
    d.cost += cost(r);
    d.vol += r.sol;
  }
  const daily = [...days.values()].filter((d) => d.vol > 0).map((d) => d.cost / d.vol);
  const recent = swaps.filter((r) => r.t > now - 7 * DAY);
  const vol = recent.reduce((n, r) => n + r.sol, 0);
  const med = daily.length >= 5 ? median(daily) : null;
  return med > 0 && vol > 0 ? recent.reduce((n, r) => n + cost(r), 0) / vol / med : null;
}

/** Consistency from the weekly snapshots once there are 4 complete weeks (else: positive days). */
function withConsistency(traders, snaps) {
  return traders.map((t) => {
    const c = weeklyConsistency(snaps, t.wallet);
    return c == null ? t : { ...t, consistency: c };
  });
}
