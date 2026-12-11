// Trader Intelligence: deterioration alerts. Information only: an alert never changes copying, buy
// sizes, pauses or the mode. Each rule fires once and clears only past a margin; the same trader and
// rule fire at most once in 24 h, and at most 10 alerts an hour go to Telegram (the rest are counted
// as "more on the dashboard"). Kept in data/ti/alerts.json; a damaged file is copied aside and kept.

import fs from 'node:fs';
import path from 'node:path';

const H = 3_600_000;
export const PER_RULE_MS = 24 * H;
export const PER_HOUR = 10;
const KEEP = 1000; // alerts kept in the file, newest

const r1 = (v) => String(Math.round(v * 10) / 10);

/** The rules in v4.8.0, with their default thresholds (shown read-only; changing them is v4.9.0). */
export const RULES = [
  { id: 'rankDrop', label: 'Rank drop', fireAt: 5, clearAt: 2, fires: 'it falls 5 or more places vs last week', clears: 'back within 2 places', fmt: (v) => `${r1(v)} places down vs last week` },
  { id: 'drawdown', label: 'Drawdown', fireAt: 25, clearAt: 15, fires: 'current drawdown ≥ 25%', clears: '≤ 15%', fmt: (v) => `current drawdown ${r1(v)}%` },
  { id: 'winRate', label: 'Win rate', fireAt: 20, clearAt: 10, strict: true, fires: '14-day win rate ≥ 20 points below the previous 14 days (≥ 5 trades in each)', clears: 'the gap is under 10 points', fmt: (v) => `14-day win rate ${r1(v)} points below the previous 14 days` },
  { id: 'copyability', label: 'Copyability', fireAt: 20, clearAt: 10, strict: true, fires: '"too fast to copy" share up ≥ 20 points over 14 days', clears: 'up under 10 points', fmt: (v) => `"too fast to copy" share up ${r1(v)} points over 14 days` },
  { id: 'costDrag', label: 'Cost drag', fireAt: 2, clearAt: 1.5, fires: 'the last 7 days\' cost drag ≥ 2 × its 30-day daily median', clears: '≤ 1.5 ×', fmt: (v) => `cost drag ${r1(v)} × its 30-day median` },
  { id: 'inactive', label: 'Inactive', fireAt: 7, clearAt: 7, strict: true, fires: 'no trade for 7 days', clears: 'a new trade', fmt: (v) => `no trade for ${r1(v)} days` },
  { id: 'unpriced', label: 'Unpriced', fireAt: 30, clearAt: 15, fires: 'unpriced share of held cost ≥ 30%', clears: '≤ 15%', fmt: (v) => `${r1(v)}% of held cost has no price` },
  { id: 'dataGap', label: 'Data gap', fireAt: 60, clearAt: 5, fires: 'the bot has not been watching for over 1 hour while running', clears: 'watching again', fmt: (v) => `not watching for ${Math.round(v)} minutes` },
];
const BY_ID = new Map(RULES.map((r) => [r.id, r]));

/** 'fire', 'clear' or null for one figure (null figure: no decision, the state stays). */
export function decide(rule, value, active) {
  if (!Number.isFinite(value)) return null;
  if (!active) return value >= rule.fireAt ? 'fire' : null;
  return (rule.strict ? value < rule.clearAt : value <= rule.clearAt) ? 'clear' : null;
}

export class AlertBook {
  constructor(file, { now = () => Date.now(), log = console } = {}) {
    this.file = file;
    this.now = now;
    this.log = log;
    this.data = this.load();
  }

  load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return { log: [], sent: [] };
    }
    try {
      const d = JSON.parse(text);
      if (Array.isArray(d.log) && Array.isArray(d.sent)) return d;
    } catch {
      // damaged: below
    }
    try {
      fs.copyFileSync(this.file, `${this.file}.unreadable-${this.now()}`, fs.constants.COPYFILE_EXCL);
    } catch {
      // the copy is a courtesy
    }
    this.log.warn?.('Trader Intelligence: the alerts file was damaged; a copy was set aside and alerts start fresh.');
    return { log: [], sent: [] };
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log.warn?.(`Trader Intelligence: could not save alerts (${e.message})`);
    }
  }

  active(w, rule) {
    return this.data.log.find((a) => a.w === w && a.rule === rule && a.cleared == null) ?? null;
  }

  /** measures: [{ w, rule, value, detail? }]. Returns { fired, cleared } (new entries / cleared ones). */
  update(measures) {
    const now = this.now();
    const fired = [];
    const cleared = [];
    for (const m of measures) {
      const rule = BY_ID.get(m.rule);
      if (!rule) continue;
      const act = this.active(m.w, m.rule);
      const d = decide(rule, m.value, !!act);
      if (d === 'clear') {
        act.cleared = now;
        cleared.push(act);
      } else if (d === 'fire') {
        const last = this.data.log.find((a) => a.w === m.w && a.rule === m.rule);
        if (last && now - last.t < PER_RULE_MS) continue; // once per trader and rule in 24 h
        const a = { t: now, w: m.w, rule: m.rule, label: rule.label, value: m.value, values: `${rule.fmt(m.value)}${m.detail ? ` · ${m.detail}` : ''} (fires when ${rule.fires}; clears when ${rule.clears})`, cleared: null };
        this.data.log.unshift(a);
        fired.push(a);
      }
    }
    if (fired.length || cleared.length) {
      this.data.log = this.data.log.slice(0, KEEP);
      this.save();
    }
    return { fired, cleared };
  }

  /** Of new alerts, those that may go to Telegram now (10 an hour); { send, more }. */
  budget(fired) {
    const now = this.now();
    this.data.sent = this.data.sent.filter((t) => now - t < H);
    const send = fired.slice(0, Math.max(0, PER_HOUR - this.data.sent.length));
    for (let i = 0; i < send.length; i++) this.data.sent.push(now);
    this.save();
    return { send, more: fired.length - send.length };
  }

  /** Alerts, newest first, optionally those raised in [from, to). */
  list({ from = -Infinity, to = Infinity } = {}) {
    return this.data.log.filter((a) => a.t >= from && a.t < to);
  }
}
