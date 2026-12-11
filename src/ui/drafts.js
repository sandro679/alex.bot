/**
 * v4.8.0: what was typed into a panel's form stays there when the panel is drawn again. The panel is
 * redrawn by a wallet check and by every update from the bot, and a redraw makes new fields; without
 * this, "Check first" emptied the wallet form (so Copy then failed) and unsaved settings could vanish.
 * Typing is kept by key until clear(prefix), after a successful Copy or Save or when another panel opens.
 */
export function createDrafts() {
  const typed = new Map();
  const read = (el) => (el.type === 'checkbox' ? el.checked : el.value);
  const write = (el, v) => {
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v ?? '';
  };
  return {
    /** Shows what was typed under this key (or the saved value) in a new field, and remembers new typing. */
    field(el, key, saved) {
      write(el, typed.has(key) ? typed.get(key) : saved);
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => typed.set(key, read(el)));
      return el;
    },
    clear(prefix = '') {
      for (const k of [...typed.keys()]) if (k.startsWith(prefix)) typed.delete(k);
    },
  };
}
