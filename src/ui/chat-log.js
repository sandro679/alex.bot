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
