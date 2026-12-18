// Step 1: AI permission control (practice only).
//
// Every tool call the chat brain (AI) makes goes through decide() before anything runs:
//   'allow'   – reading, preparing a sale (the sale itself still needs your tap), or pausing (it only
//               lowers risk, so it happens at once);
//   'approve' – any other change: nothing happens until you tap Approve in Telegram or the app. The
//               approval is bound to the exact change shown, works once, and expires after 10 minutes.
//               Approvals live only in memory, so a restart cancels them all;
//   'refuse'  – an unknown tool, bad input, or a value above a hard limit.
//
// Hard limits (maximum per buy, per coin and per day) come only from .env (HARD_MAX_BUY,
// HARD_MAX_COIN, HARD_MAX_DAILY), are read once at start, and can't be changed from the app, Telegram
// or the AI. The trader enforces them on every buy (src/trader.js), whatever the settings say.
// Nothing here can switch to live mode: LIVE_LOCK stays permanent (src/wallet-identity.js).

import { AI_REFUSAL } from './emergency.js';
import crypto from 'node:crypto';
import { parseSetting } from './config.js';
import { isAddress } from './base58.js';

export const APPROVAL_TTL_MS = 10 * 60_000;
const MAX_PENDING = 20;

/** Practice-only defaults when .env sets none. Every buy, however configured, stays under these. */
export const DEFAULT_HARD_LIMITS = Object.freeze({ maxBuySol: 0.5, maxCoinSol: 0.5, maxDailySol: 10 });

/** Checks hard limits (from .env or defaults): each must be a positive, finite number. Returns a frozen copy. */
export function hardLimitsFrom(raw = {}) {
  const out = {};
  for (const k of Object.keys(DEFAULT_HARD_LIMITS)) {
    const v = raw[k] ?? DEFAULT_HARD_LIMITS[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`Hard limit ${k} must be a positive number (it is ${String(v)})`);
    out[k] = v;
  }
  return Object.freeze(out);
}

/** The tools that only read (or, for prepare_sell, prepare a button you still have to tap). */
const READ_ONLY = new Set(['get_overview', 'list_positions', 'get_today', 'get_team', 'list_wallets', 'get_results', 'check_wallet', 'token_info', 'prepare_sell']);
/** The tools that change something. */
const CHANGES = new Set(['add_wallet', 'remove_wallet', 'set_wallet_size', 'rename_wallet', 'set_paused', 'change_setting', 'set_first_entry', 'set_wallet_chase']);

/** Settings whose value is a SOL amount capped by a hard limit, and which limit caps it. */
const CAPPED_SETTINGS = { buySol: 'buy', maxCoinSol: 'maxCoinSol', dailyLimitSol: 'maxDailySol' };
/** The cap that applies: a buy size is capped by the lower of the per-buy and per-coin limits. */
const capOf = (hardLimits, cap) => (cap === 'buy' ? Math.min(hardLimits.maxBuySol, hardLimits.maxCoinSol) : hardLimits[cap]);
const capEnv = (cap) => (cap === 'buy' ? 'HARD_MAX_BUY / HARD_MAX_COIN' : LIMIT_ENV[cap]);
const LIMIT_ENV = { maxBuySol: 'HARD_MAX_BUY', maxCoinSol: 'HARD_MAX_COIN', maxDailySol: 'HARD_MAX_DAILY' };

const str = (v, max = 100) => String(v ?? '').trim().slice(0, max);

/**
 * The one decision for an AI tool call. Returns { verdict, reason?, safety?, input?, summary? }.
 * `safety` marks a refusal by a safety rule (unknown tool, above a hard limit), not just bad input.
 * For 'approve', `input` is the cleaned copy that will run after your tap (never the AI's own object)
 * and `summary` is the exact change shown on the button.
 */
export function decide(name, rawInput, { hardLimits = DEFAULT_HARD_LIMITS, walletName = (w) => w, emergencyStop = false } = {}) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  // 4e: during an emergency stop the AI may only read. Every change and every prepared sale is refused,
  // also at the moment of an approval tap (decide runs again then).
  if (emergencyStop && (CHANGES.has(name) || name === 'prepare_sell')) return { verdict: 'refuse', safety: true, reason: AI_REFUSAL };
  if (READ_ONLY.has(name)) return { verdict: 'allow' };
  if (!CHANGES.has(name)) return { verdict: 'refuse', safety: true, reason: `Unknown tool ${str(name, 40)}` };
  switch (name) {
    case 'set_paused':
      if (typeof input.paused !== 'boolean') return { verdict: 'refuse', reason: 'paused must be true or false' };
      // Pausing only lowers risk, so it happens at once. Resuming needs your tap.
      if (input.paused) return { verdict: 'allow' };
      return { verdict: 'approve', input: { paused: false }, summary: 'Resume copying new buys' };
    case 'change_setting': {
      const r = parseSetting(input.setting, input.value);
      if (r.error) return { verdict: 'refuse', reason: r.error };
      const cap = CAPPED_SETTINGS[r.key];
      if (cap && r.value > capOf(hardLimits, cap)) {
        return { verdict: 'refuse', safety: true, reason: `${r.def.label} can't be above the hard limit of ${capOf(hardLimits, cap)} SOL (${capEnv(cap)} in .env; the AI can't change it)` };
      }
      return { verdict: 'approve', input: { setting: String(input.setting).toLowerCase(), value: r.value }, summary: `Change "${r.def.short}" to ${r.value}` };
    }
    case 'set_wallet_size': {
      const w = str(input.wallet);
      const sol = Number(input.sol);
      if (!w) return { verdict: 'refuse', reason: 'Which wallet?' };
      if (!Number.isFinite(sol) || sol < 0) return { verdict: 'refuse', reason: 'sol must be 0 or a positive number' };
      if (sol > capOf(hardLimits, 'buy')) return { verdict: 'refuse', safety: true, reason: `A buy size can't be above the hard limit of ${capOf(hardLimits, 'buy')} SOL (${capEnv('buy')} in .env; the AI can't change it)` };
      return { verdict: 'approve', input: { wallet: w, sol }, summary: sol === 0 ? `Use the normal buy size for ${walletName(w)}` : `Buy ${sol} SOL per copied buy from ${walletName(w)}` };
    }
    case 'set_wallet_chase': {
      // v4.9.6: one wallet's own price limit, after your tap like every change.
      const w = str(input.wallet);
      const pct = Number(input.pct);
      if (!w) return { verdict: 'refuse', reason: 'Which wallet?' };
      if (!Number.isFinite(pct) || (pct !== 0 && (pct < 1 || pct > 1000))) return { verdict: 'refuse', reason: 'pct must be 0 (the normal limit) or 1 to 1000' };
      return { verdict: 'approve', input: { wallet: w, pct }, summary: pct === 0 ? `Use the normal price limit for ${walletName(w)}` : `Price limit +${pct}% for ${walletName(w)}` };
    }
    case 'add_wallet': {
      const address = str(input.address, 60);
      if (!isAddress(address)) return { verdict: 'refuse', reason: 'Not a valid Solana wallet address' };
      const name = str(input.name, 30);
      return { verdict: 'approve', input: { address, ...(name ? { name } : {}) }, summary: `Start copying ${name ? `${name} (${address})` : address}` };
    }
    case 'remove_wallet': {
      const w = str(input.wallet);
      if (!w) return { verdict: 'refuse', reason: 'Which wallet?' };
      return { verdict: 'approve', input: { wallet: w }, summary: `Stop copying ${walletName(w)}` };
    }
    // v4.9.5: the first-entry rule waits for your tap like every change. (There is no AI tool to turn a
    // paused wallet back on: you type /resume NAME yourself, in Telegram or the app's chat.)
    case 'set_first_entry': {
      const w = str(input.wallet);
      if (!w) return { verdict: 'refuse', reason: 'Which wallet?' };
      if (typeof input.on !== 'boolean') return { verdict: 'refuse', reason: 'on must be true or false' };
      return { verdict: 'approve', input: { wallet: w, on: input.on }, summary: `Turn the first-entry rule ${input.on ? 'on' : 'off'} for ${walletName(w)}` };
    }
    case 'rename_wallet': {
      const w = str(input.wallet);
      const n = str(input.name, 30);
      if (!w || !n) return { verdict: 'refuse', reason: 'Which wallet, and what new name?' };
      return { verdict: 'approve', input: { wallet: w, name: n }, summary: `Rename ${walletName(w)} to ${n}` };
    }
  }
  return { verdict: 'refuse', reason: 'Not allowed' };
}

/**
 * Pending approvals, in memory only (a restart cancels them all). Each is bound to one tool and its
 * cleaned input, expires after APPROVAL_TTL_MS, and can be used or declined once.
 */
export class Approvals {
  constructor({ now = () => Date.now(), ttlMs = APPROVAL_TTL_MS } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.items = new Map();
  }

  create({ tool, input, summary }) {
    // Keep the list short: the oldest pending ones are dropped (they could no longer be approved).
    while (this.items.size >= MAX_PENDING) this.items.delete(this.items.keys().next().value);
    const id = crypto.randomBytes(9).toString('base64url');
    const at = this.now();
    const item = Object.freeze({ id, tool, input: Object.freeze({ ...input }), summary, createdAt: at, expiresAt: at + this.ttlMs });
    this.items.set(id, { item, state: 'pending' });
    return item;
  }

  /** Takes an approval for running: { item } once, or { error } (unknown, expired, used, declined). */
  take(id) {
    const e = this.items.get(String(id ?? ''));
    if (!e) return { error: 'This approval is unknown or was cancelled by a restart. Nothing was changed. Ask again if you still want it.' };
    if (e.state === 'used') return { error: 'This approval was already used. Nothing more was changed.' };
    if (e.state === 'declined') return { error: 'You said no to this change. Nothing was changed.' };
    if (this.now() > e.item.expiresAt) {
      e.state = 'expired';
      return { error: 'This approval expired (they last 10 minutes). Nothing was changed. Ask again if you still want it.' };
    }
    if (e.state === 'cancelled') return { error: 'This approval was cancelled by the emergency stop. Nothing was changed.' };
    if (e.state !== 'pending') return { error: 'This approval expired. Nothing was changed.' };
    e.state = 'used';
    return { item: e.item };
  }

  /** 4e: the emergency stop cancels every pending approval. Returns how many were pending. */
  cancelAll() {
    let n = 0;
    for (const e of this.items.values()) {
      if (e.state === 'pending') {
        e.state = 'cancelled';
        n++;
      }
    }
    return n;
  }

  /** Says no to a pending approval. Returns what it was before: 'pending', 'used', 'declined', 'expired' or 'unknown'. */
  decline(id) {
    const e = this.items.get(String(id ?? ''));
    if (!e) return 'unknown';
    const was = e.state === 'pending' && this.now() > e.item.expiresAt ? 'expired' : e.state;
    if (e.state === 'pending') e.state = 'declined';
    return was;
  }

  pending() {
    return [...this.items.values()].filter((e) => e.state === 'pending' && this.now() <= e.item.expiresAt).map((e) => e.item);
  }
}
