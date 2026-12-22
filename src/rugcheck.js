// v4.9.0: RugCheck (https://api.rugcheck.xyz), an optional outside opinion for the rug shield.
// It never blocks a copy by failing: a slow, missing or unreadable answer gives null, and
// src/rug-guard.js judgeRugCheck() passes null as "unavailable". Answers are kept for 5 minutes.

import { netFetch } from './net.js';

export const RUGCHECK_BASE = 'https://api.rugcheck.xyz/v1/tokens';
export const RUGCHECK_TIMEOUT_MS = 2500;
const CACHE_MS = 5 * 60_000;

export class RugCheck {
  constructor({ baseUrl = RUGCHECK_BASE, timeoutMs = RUGCHECK_TIMEOUT_MS, fetchImpl = netFetch, now = () => Date.now(), log = console } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.now = now;
    this.log = log;
    this.cache = new Map();
    this.stats = { asked: 0, answered: 0, failed: 0 };
  }

  /** The report summary for a coin, or null (never throws). */
  async summary(mint, { again = false } = {}) {
    if (typeof mint !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return null;
    const hit = this.cache.get(mint);
    // `again` (v4.10.0): a missing answer that was asked very early isn't kept, it is asked once more.
    if (hit && this.now() - hit.at < CACHE_MS && !(again && hit.value == null)) return hit.value;
    this.stats.asked++;
    let value = null;
    try {
      const res = await this.fetch('RugCheck', `${this.baseUrl}/${mint}/report/summary`, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: 'application/json' } });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (body && typeof body === 'object' && Array.isArray(body.risks)) value = body;
      }
    } catch (e) {
      this.log.warn?.(`RugCheck: ${e.message}`);
    }
    if (value) this.stats.answered++;
    else this.stats.failed++;
    this.cache.set(mint, { at: this.now(), value });
    if (this.cache.size > 1000) this.cache.delete(this.cache.keys().next().value);
    return value;
  }
}
