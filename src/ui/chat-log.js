// L21: the dashboard's chat keeps only its newest entries in the page, like the copy kept in browser
// storage. Older lines leave the page (as after a reload); trades stay in the history, on the Results
// screen and in Telegram. Nothing here touches trading or saved data.

/** The same limit as the copy kept in browser storage. */
export const CHAT_MAX = 150;

/**
 * Adds entries to the chat list and keeps only the newest `max`, in order. Changes `list` in place
 * and returns how many entries were added: the caller counts these, because once the list is full
 * its length no longer changes, so the length can't tell the page to redraw (that would hide new
 * trades).
 */
export function addToChat(list, items, max = CHAT_MAX) {
  const add = Array.isArray(items) ? items : [items];
  for (const it of add) list.push(it);
  if (list.length > max) list.splice(0, list.length - max);
  return add.length;
}

/** At most this many "skipped" lines stay in the chat (approved 10 Dec): display only. */
export const SKIP_LINES_MAX = 50;

/** A chat entry that reports a skipped buy (older stored entries have no `skip` flag, only the text). */
export const isSkipLine = (x) => x?.skip === true || (x?.type === 'event' && typeof x.text === 'string' && x.text.startsWith('⏭ Skipped '));

/**
 * Keeps only the newest `max` skipped-buy lines in the chat list, in place; every other entry stays.
 * Returns how many lines it removed. This only limits what the page shows: the bot's skip records,
 * its counts and the evening summary are untouched.
 */
export function capSkipLines(list, max = SKIP_LINES_MAX) {
  let extra = list.filter(isSkipLine).length - max;
  if (extra <= 0) return 0;
  const removed = extra;
  for (let i = 0; i < list.length && extra > 0; ) {
    if (isSkipLine(list[i])) {
      list.splice(i, 1);
      extra--;
    } else i++;
  }
  return removed;
}

/** A stored chat list as loaded at start: only its newest `max` entries (a list, whatever was stored). */
export function loadChat(stored, max = CHAT_MAX) {
  return Array.isArray(stored) ? stored.slice(-max) : [];
}

/**
 * L21 (option A): the chat is built only while it is on screen: the Chat tab, or the setup steps
 * (shown in the chat area before setup is done). Away from it nothing is built; opening it draws
 * the newest entries, including those added while it was closed.
 */
export function chatShown({ setupDone, tab }) {
  return !setupDone || tab === 'chat';
}
