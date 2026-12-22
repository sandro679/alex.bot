// Step 4e: the emergency stop (approved 9 Dec; design claude/step4-emergency-stop-design.md).
//
// One tap stops all AUTOMATED practice activity: copy buys, automatic exits (stop-loss, take-profit,
// ladder, trailing stop, time stop, missed-sell), copied sells, automatic retries and everything the AI asks for.
// It is saved in state.json, so it holds across restarts, and only the owner lifts it, in two
// deliberate steps (a resume offer, then "Yes, resume all automatic trading" within 10 minutes).
// Manual sells stay possible, one position at a time, each with a fresh confirmation made during the
// stop. Positions are never changed by the stop itself.
//
// This file holds the pure rules; trader.js keeps the record, commands.js and dashboard.js the UI.

import crypto from 'node:crypto';

export const RESUME_OFFER_MS = 10 * 60_000;
export const MANUAL_CONFIRM_MS = 10 * 60_000;

/**
 * The active stop, or null. Fails closed: a record that exists but is damaged (not an object, no
 * valid time) counts as an active stop (from time 0), so a damaged record can never lift it.
 */
export function stopOf(state) {
  const s = state?.emergencyStop;
  if (s === undefined || s === null) return null;
  if (typeof s === 'object' && !Array.isArray(s) && Number.isFinite(s.at)) return s;
  return { at: 0, source: 'unreadable record', damaged: true };
}

export const newOfferId = () => crypto.randomBytes(9).toString('base64url');

/** v4.9.8: the share of a coin the take-profit ladder sells (the "laddersize" setting; 50% = half, as before). */
export function ladderFraction(s) {
  const p = Number(s?.ladderSellPct ?? 50);
  return Number.isFinite(p) && p >= 1 && p <= 100 ? p / 100 : 0.5;
}

/**
 * v4.9.8 time stop: true when the position has been open at least `timeStopMin` minutes and is worth less
 * than its cost plus `timeStopPct` %. Off (false) when timeStopMin is 0 or the times are unknown.
 */
export function timeStopDue(pos, value, s, now) {
  const mins = Number(s?.timeStopMin ?? 0);
  if (!(mins > 0) || !Number.isFinite(now) || !Number.isFinite(pos?.openedAt)) return false;
  if (now - pos.openedAt < mins * 60_000) return false;
  const need = Number(s.timeStopPct ?? 0);
  return value < pos.costSol * (1 + (Number.isFinite(need) ? need : 0) / 100);
}

/**
 * Which automatic exit would fire for this position at `value` (SOL), with these settings, or null.
 * The same rule checkExits uses; also used for the resume summary (with the last known value).
 * `now` (ms) is only needed for the v4.9.8 time stop; without it the time stop is not checked.
 */
export function exitDecision(pos, value, s, { trailArm, now = null }) {
  if (value == null || !(pos.costSol > 0)) return null;
  const change = value / pos.costSol - 1;
  const fromPeak = pos.peakSol > 0 ? value / pos.peakSol - 1 : 0;
  if (s.stopLossPct && change <= -s.stopLossPct / 100) return { kind: 'stop-loss', fraction: 1, change, fromPeak };
  if (s.takeProfitPct && change >= s.takeProfitPct / 100) return { kind: 'take-profit', fraction: 1, change, fromPeak };
  if (s.ladderPct && !pos.ladderDone && change >= s.ladderPct / 100) return { kind: 'ladder', fraction: ladderFraction(s), change, fromPeak };
  if (s.trailingStopPct && pos.peakSol >= pos.costSol * trailArm && fromPeak <= -s.trailingStopPct / 100) return { kind: 'trailing', fraction: 1, change, fromPeak };
  if (timeStopDue(pos, value, s, now)) return { kind: 'time-stop', fraction: 1, change, fromPeak };
  return null;
}

/** The text that explains the stop's boundary (Telegram and the dashboard use the same words). */
export const STOP_RULES =
  'Copy buys, automatic exits (stop-loss, take-profit, trailing stop), copied sells, automatic retries and all AI actions are stopped. ' +
  'Your positions are kept exactly as they are: no automatic exit runs, so a position can fall below its stop-loss while the stop is on. ' +
  'You can still sell a position by hand: one at a time, each with a new confirmation.';

export const AI_REFUSAL = 'The emergency stop is on: AI actions are blocked until you resume automatic trading yourself.';
