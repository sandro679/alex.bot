// The page's memory of a "Sell all" it sent (R1.3, 30 Nov). Kept in the browser's local storage
// (one entry per mode), so it survives a refresh, a closed tab or a second tab; it holds only a
// random request ID and two times. After a dropped connection or a refresh, the page asks the bot
// what became of that request and shows exactly one of: still running, its final report, stopped by
// a restart (outcome unknown), or the bot can't be reached (outcome unknown). It never says a sale
// finished without the bot's own report. Pure functions, so they can be tested outside the browser.

export const KEY_PREFIX = 'alexbot.sellAll.';
export const MODES = ['practice', 'live'];

export const TEXT = {
  lost: "The connection dropped while selling, so the outcome is unknown for now: some positions may have been sold. Nothing will be sold again automatically. I'll check with the bot and show what happened.",
  restarted:
    'The bot restarted during the sale, so it stopped part-way. The outcome is unknown for any position not shown as sold. Nothing will be sold again automatically. Check Positions and Telegram.',
  unreachable: "Can't reach the bot. The sale may still be running or may have stopped; the outcome is unknown. Nothing will be sold again automatically.",
  noRecord: 'The bot has no record of this sale (it may not have arrived). The outcome is unknown. Nothing will be sold again automatically. Check Positions before trying again.',
  notStarted: "The sale didn't start, so nothing was sold.",
};

/** A new random request ID. */
export function newRequestId(c = globalThis.crypto) {
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Remembers a sent "Sell all" for its mode. Storage errors are ignored (the page still works). */
export function saveEntry(storage, mode, entry) {
  try {
    storage.setItem(KEY_PREFIX + mode, JSON.stringify(entry));
    return true;
  } catch {
    return false;
  }
}

/** The remembered "Sell all" of a mode, or null. */
export function loadEntry(storage, mode) {
  try {
    const v = JSON.parse(storage.getItem(KEY_PREFIX + mode));
    return v && typeof v.requestId === 'string' && v.mode === mode ? v : null;
  } catch {
    return null;
  }
}

export function clearEntry(storage, mode) {
  try {
    storage.removeItem(KEY_PREFIX + mode);
  } catch {
    /* ignored */
  }
}

/**
 * What to show for a remembered request.
 *   entry: { requestId, mode, botStartedAt }
 *   answer: null when the bot couldn't be reached, else the status reply
 *           { botStartedAt, operation, active }.
 * Returns { kind, message, keep }: keep = keep the entry and ask again later.
 * kind: 'running' | 'done' | 'restarted' | 'noRecord' | 'unreachable'.
 */
export function decide(entry, answer) {
  if (!answer) return { kind: 'unreachable', message: TEXT.unreachable, keep: true };
  const op = answer.operation;
  if (op && op.requestId === entry.requestId) {
    if (op.state === 'running') return { kind: 'running', message: `Connection lost. The sale is still running on the bot (${op.done} of ${op.total} done). I'll show the result when it finishes.`, keep: true };
    if (op.state === 'not-started') return { kind: 'done', message: TEXT.notStarted, keep: false };
    if (op.message) return { kind: 'done', message: op.message, keep: false };
    // A finished operation without its report text: never claim it completed.
    return { kind: 'noRecord', message: TEXT.noRecord, keep: false };
  }
  if (entry.botStartedAt != null && answer.botStartedAt != null && answer.botStartedAt !== entry.botStartedAt) return { kind: 'restarted', message: TEXT.restarted, keep: false };
  return { kind: 'noRecord', message: TEXT.noRecord, keep: false };
}
