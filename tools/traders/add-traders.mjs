// Adds a list of traders to a running Alex Bot, through its own dashboard on this computer.
//
//   node tools/traders/add-traders.mjs              show what would be added (changes nothing)
//   node tools/traders/add-traders.mjs --add        add them
//   node tools/traders/add-traders.mjs --remove     take exactly the traders of the list out again
//   ... LIST.json                                   another list (default: v4.9.9.json next to this file)
//
// It only adds or removes traders. It never changes a setting, never switches practice/live, and refuses
// to run while the bot is in live mode. Traders you already copy are left as they are (name, size, pause).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LIST = path.join(HERE, 'v4.9.9.json');
export const MAX_WALLETS = 25; // the bot's own limit (src/commands.js)
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Reads and checks a list: valid addresses, short unique names, no address twice. */
export function readList(file) {
  const traders = JSON.parse(fs.readFileSync(file, 'utf8')).traders;
  if (!Array.isArray(traders) || !traders.length) throw new Error('The list has no traders.');
  const names = new Set();
  const seen = new Set();
  for (const t of traders) {
    const name = String(t.name ?? '').trim();
    if (!ADDRESS.test(t.address ?? '')) throw new Error(`Not a Solana address: ${t.address}`);
    if (!name || name.length > 30) throw new Error(`Bad name for ${t.address}`);
    if (names.has(name.toLowerCase())) throw new Error(`Name used twice: ${name}`);
    if (seen.has(t.address)) throw new Error(`Address used twice: ${t.address}`);
    names.add(name.toLowerCase());
    seen.add(t.address);
  }
  return traders;
}

/** What to do for this list, given the wallets the bot copies now ([{ address, name }]). */
export function plan(traders, wallets, remove = false) {
  const now = new Map(wallets.map((w) => [w.address, w]));
  const todo = traders.filter((t) => now.has(t.address) === remove);
  if (remove) return { todo, skip: traders.filter((t) => !now.has(t.address)) };
  const taken = new Set(wallets.map((w) => String(w.name ?? '').toLowerCase()));
  const clash = todo.find((t) => taken.has(t.name.toLowerCase()));
  if (clash) throw new Error(`You already use the name "${clash.name}" for another trader. Rename that one first.`);
  if (wallets.length + todo.length > MAX_WALLETS) throw new Error(`That would be ${wallets.length + todo.length} traders; the bot copies at most ${MAX_WALLETS}.`);
  return { todo, skip: traders.filter((t) => now.has(t.address)) };
}

export async function run({ base = 'http://127.0.0.1:3777', file = DEFAULT_LIST, add = false, remove = false, log = console.log } = {}) {
  if (add && remove) throw new Error('Use --add or --remove, not both.');
  const traders = readList(file);
  const headers = { 'x-alex-bot': '1', 'content-type': 'application/json' };
  const call = async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j;
  };
  const state = async () => (await call('/api/state'));
  const s = await state();
  if (s.mode !== 'practice') throw new Error('The bot is not in practice mode: nothing was changed.');
  const { todo, skip } = plan(traders, s.wallets ?? [], remove);
  for (const t of skip) log(`· ${t.name}: ${remove ? 'not copied' : 'already copied'}, left alone`);
  for (const t of todo) {
    if (add) await call('/api/wallets/add', { address: t.address, name: t.name });
    else if (remove) await call('/api/wallets/remove', { address: t.address });
    log(`${add ? '✓ added' : remove ? '✓ removed' : 'would add'} ${t.name} ${t.address}`);
  }
  const after = (await state()).wallets.length;
  log(`${after} traders copied now.${add || remove ? '' : ' Nothing was changed: run again with --add.'}`);
  return { todo, skip, after };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const a = process.argv.slice(2);
  const file = a.find((x) => !x.startsWith('--'));
  run({ add: a.includes('--add'), remove: a.includes('--remove'), ...(file ? { file: path.resolve(file) } : {}) }).catch((e) => {
    console.error(/fetch failed/.test(e.message) ? 'Alex Bot is not running on this computer. Start it first.' : `Stopped: ${e.message}`);
    process.exit(1);
  });
}
