// Minimal Telegram Bot API client: long-polls for your commands and sends you alerts.
// Only the owner (TELEGRAM_OWNER_ID) can control the bot; everyone else is ignored.

import { netFetch } from './net.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ------------------------------------------------------------------ the command log
// Telegram keeps a message until the bot next asks for messages ("An update is considered confirmed
// as soon as getUpdates is called with an offset higher than its update_id"). If the bot stops in
// between, Telegram delivers the message again. The command log in state.json remembers which
// commands were already handled, and which one was running, so a restart never runs a command twice.

const LOG_KEEP_MS = 24 * 60 * 60 * 1000; // Telegram keeps undelivered updates for up to 24 hours
const LOG_KEEP_MAX = 500;

/** The identity of an update besides its number: chat + message for a typed message, the tap's own id for a tap. */
export function updateIdentity(u) {
  if (u?.callback_query) return `q:${u.callback_query.id}`;
  if (u?.message) return `m:${u.message.chat?.id}:${u.message.message_id}`;
  return null;
}

/**
 * `state.telegram` = { handled: [{ u, k, at }], open: { u, k, at, type, cmd, args, risk } | null }.
 * u = update number, k = updateIdentity(). The text of messages to the AI is never stored.
 */
export class CommandLog {
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
  }

  get data() {
    const s = this.store.data;
    if (!s.telegram || typeof s.telegram !== 'object') s.telegram = { handled: [], open: null };
    if (!Array.isArray(s.telegram.handled)) s.telegram.handled = [];
    if (s.telegram.open === undefined || (s.telegram.open !== null && typeof s.telegram.open !== 'object')) s.telegram.open = null;
    return s.telegram;
  }

  prune() {
    const cutoff = this.now() - LOG_KEEP_MS;
    const d = this.data;
    d.handled = d.handled.filter((h) => h && typeof h.at === 'number' && h.at > cutoff).slice(-LOG_KEEP_MAX);
  }

  /** A duplicate has the same update number AND the same identity (a real re-delivery has both). */
  isHandled(u) {
    const k = updateIdentity(u);
    return this.data.handled.some((h) => h.u === u.update_id && h.k === k);
  }

  /** Records the command as running and saves at once. Throws if it can't be saved. */
  begin(u, { type, cmd, args, risk }) {
    const d = this.data;
    d.open = { u: u.update_id, k: updateIdentity(u), at: this.now(), type, cmd, ...(args ? { args } : {}), risk };
    try {
      this.store.saveNow();
    } catch (e) {
      d.open = null;
      throw e;
    }
  }

  /**
   * Adds details to the running command's record (e.g. the exact coins a sale is for) and saves at
   * once. Throws if it can't be saved (the added details are taken back). No-op without a running command.
   */
  annotate(extra) {
    const o = this.data.open;
    if (!o) return false;
    const before = { ...o };
    Object.assign(o, extra);
    try {
      this.store.saveNow();
    } catch (e) {
      this.data.open = before;
      throw e;
    }
    return true;
  }

  /** Marks the update handled in memory only (used when the log can't be saved). */
  remember(u) {
    this.data.handled.push({ u: u.update_id, k: updateIdentity(u), at: this.now() });
  }

  /** Records the command as handled and saves at once (together with whatever the command changed). */
  finish(u) {
    const d = this.data;
    this.remember(u);
    d.open = null;
    this.prune();
    this.store.saveNow(); // may throw; the caller logs it
  }
}

/** How the bot names a command in a message to you (HTML). */
function commandLabel({ type, cmd, args }) {
  if (type === 'tap') return { running: 'handling a button you tapped', run: 'handle the button you tapped' };
  if (cmd === 'text') return { running: 'answering your message', run: 'answer your message' };
  const c = `<code>/${escHtml(cmd)}${args?.length ? ` ${escHtml(args.join(' '))}` : ''}</code>`;
  return { running: `running ${c}`, run: `run ${c}` };
}

export const COMMAND_MENU = [
  { command: 'status', description: 'Mode, limits and what the bot is doing' },
  { command: 'add', description: 'Copy a wallet: /add <address> <name>' },
  { command: 'wallets', description: 'Wallets you are copying' },
  { command: 'remove', description: 'Stop copying: /remove <name>' },
  { command: 'size', description: 'Own buy size for one wallet: /size <name> 0.2' },
  { command: 'rename', description: 'Rename a wallet: /rename <old> <new>' },
  { command: 'check', description: 'Report card for a wallet: /check <address>' },
  { command: 'positions', description: 'Open trades and their profit' },
  { command: 'sell', description: 'Sell now: /sell 1 or /sell all' },
  { command: 'pnl', description: 'Results so far' },
  { command: 'today', description: "Today's summary" },
  { command: 'team', description: 'Is every part of the bot working?' },
  { command: 'pause', description: 'Stop new buys (sells still copied)' },
  { command: 'resume', description: 'Copy buys again (or /resume <name> for one wallet)' },
  { command: 'settings', description: 'Show settings' },
  { command: 'set', description: 'Change a setting: /set buy 0.1' },
  { command: 'wallet', description: "The bot's own wallet and balance" },
  { command: 'live', description: 'Switch to real money' },
  { command: 'practice', description: 'Switch to practice (no real money)' },
  { command: 'help', description: 'All commands' },
];

function splitMessage(text, max = 4000) {
  if (text.length <= max) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

export class Telegram {
  constructor({ token, ownerId, apiBase = 'https://api.telegram.org', log = console }) {
    this.token = token;
    this.ownerId = ownerId ? String(ownerId) : '';
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.log = log;
    this.offset = 0;
    this.running = false;
    this.onCommand = null;
  }

  async api(method, body = {}, timeoutMs = 15_000) {
    const res = await netFetch('Telegram', `${this.apiBase}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) {
      const err = new Error(`Telegram ${method}: ${json.description || `HTTP ${res.status}`}`);
      err.status = res.status;
      err.retryAfter = json.parameters?.retry_after;
      throw err;
    }
    return json.result;
  }

  /** opts: { chatId, replyMarkup } (a plain chat id also works). */
  async send(text, opts = {}) {
    const { chatId = this.ownerId, replyMarkup = null } = typeof opts === 'object' && opts !== null ? opts : { chatId: opts };
    if (!chatId) {
      this.log.info(`[alert] ${String(text).replace(/<[^>]+>/g, '')}`);
      return;
    }
    for (const chunk of splitMessage(String(text))) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.api('sendMessage', {
            chat_id: chatId,
            text: chunk,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          });
          break;
        } catch (e) {
          if (e.retryAfter) {
            await sleep(e.retryAfter * 1000);
            continue;
          }
          if (e.status === 400) {
            // Formatting problem: send it as plain text instead.
            await this.api('sendMessage', { chat_id: chatId, text: chunk.replace(/<[^>]+>/g, ''), ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }).catch(() => {});
            break;
          }
          this.log.warn(e.message);
          await sleep(1000);
        }
      }
    }
  }

  /** Replaces the text (and buttons) of a message the bot sent earlier. */
  async edit(chatId, messageId, text, replyMarkup = null) {
    try {
      await this.api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: String(text).slice(0, 4000),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: replyMarkup ?? { inline_keyboard: [] },
      });
    } catch (e) {
      if (!/not modified/i.test(e.message)) this.log.warn(e.message);
    }
  }

  /** Replaces only the buttons under a message (null removes them). */
  async editButtons(chatId, messageId, replyMarkup = null) {
    try {
      await this.api('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup ?? { inline_keyboard: [] } });
    } catch (e) {
      if (!/not modified/i.test(e.message)) this.log.warn(e.message);
    }
  }

  async start() {
    this.running = true;
    try {
      this.me = await this.api('getMe');
      this.log.info(`Telegram bot @${this.me.username} is ready`);
    } catch (e) {
      this.log.error(`${e.message} — check TELEGRAM_BOT_TOKEN in .env`);
    }
    await this.api('setMyCommands', { commands: COMMAND_MENU }).catch(() => {});
    await this.recoverInterrupted().catch((e) => this.log.error(`command log: ${e.message}`));
    this.loop();
  }

  stop() {
    this.running = false;
  }

  async loop() {
    while (this.running) {
      try {
        // The first call (timeout 0) only collects what piled up while the bot was off.
        const backlog = !this.polledOnce;
        const updates = await this.api('getUpdates', { offset: this.offset, timeout: backlog ? 0 : 50, allowed_updates: ['message', 'callback_query'] }, 65_000);
        this.lastPollOkAt = Date.now();
        this.lastPollError = null;
        // Two copies of Alex Bot fight over the same Telegram bot ("409 Conflict"). Once 90 s pass
        // without a conflict, only one is left.
        if (this.conflictAt && Date.now() - this.conflictAt > (this.conflictClearMs ?? 90_000)) {
          this.conflictAt = null;
          this.onConflictEnd?.();
        }
        let skippedTaps = 0;
        for (const u of updates) {
          this.offset = u.update_id + 1;
          // A button tapped while the bot was off (e.g. "Sell" or "Go live" hours ago) is not run now:
          // the moment has passed. Old typed commands are skipped in handleUpdate.
          // Already handled before a restart (Telegram delivered it again): never run it twice.
          if (this.cmdLog?.isHandled(u)) {
            this.log.info(`Skipped Telegram update ${u.update_id}: it was already handled before a restart`);
            continue;
          }
          if (backlog && u.callback_query) {
            skippedTaps++;
            await this.api('answerCallbackQuery', { callback_query_id: u.callback_query.id, text: 'I was off when you tapped this. Tap again if you still want it.' }).catch(() => {});
            continue;
          }
          await this.handleUpdate(u).catch((e) => this.log.error(`command failed: ${e.stack || e.message}`));
        }
        if (backlog) {
          this.polledOnce = true;
          if (skippedTaps && this.ownerId) {
            await this.send(`⏸ While I was off, you tapped ${skippedTaps} button${skippedTaps === 1 ? '' : 's'}. To be safe I didn't run ${skippedTaps === 1 ? 'it' : 'them'} now. Tap again if you still want ${skippedTaps === 1 ? 'it' : 'them'}.`).catch(() => {});
          }
        }
      } catch (e) {
        if (!this.running) break;
        this.lastPollError = e.message;
        if (e.status === 409 && /other getUpdates/i.test(e.message)) {
          const first = !this.conflictAt;
          this.conflictAt = Date.now();
          if (first) this.onConflict?.();
          await sleep(1000);
          continue;
        }
        this.log.warn(`Telegram polling: ${e.message}`);
        await sleep(3000);
      }
    }
  }

  /**
   * After a start: a command that was running when the bot stopped (crash, power cut) is not run
   * again automatically unless it only shows something. You are told instead.
   */
  async recoverInterrupted() {
    const L = this.cmdLog;
    if (!L) return;
    L.prune();
    const o = L.data.open;
    if (!o) return;
    L.data.open = null;
    // A plain view is left for Telegram to deliver again; anything else is marked handled.
    if (o.risk !== 'view') L.data.handled.push({ u: o.u, k: o.k, at: L.now() });
    try {
      L.store.saveNow();
    } catch (e) {
      this.log.error(`could not save the command log: ${e.message}`);
    }
    if (o.risk === 'view') return;
    this.log.warn(`Not running ${o.type === 'tap' ? `tap ${o.cmd}` : `/${o.cmd}`} again: the bot stopped while it was running`);
    if (!this.ownerId) return;
    // A sale says exactly which coins, and what happened to each (commands.js).
    let report = null;
    try {
      report = o.sale && this.describeInterrupted ? await this.describeInterrupted(o) : null;
    } catch (e) {
      this.log.error(`restart report: ${e.message}`);
    }
    if (report) return this.send(report.text, { replyMarkup: report.markup ?? null }).catch(() => {});
    await this.send(
      `⚠️ I restarted while I was ${commandLabel(o).running}. It may or may not have finished, so I didn't do it again.\nCheck with /status or /positions, and send it again if you still want it.`,
    ).catch(() => {});
  }

  /** Runs one command with the command log around it (see CommandLog). */
  async runLogged(update, info, fn) {
    const L = this.cmdLog;
    if (!L) return fn();
    const risk = this.riskOf ? this.riskOf(info.type, info.cmd, info.args ?? []) : 'action';
    const record = { ...info, args: info.cmd === 'text' ? undefined : info.args, risk };
    try {
      L.begin(update, record);
    } catch (e) {
      this.log.error(`could not save the command log: ${e.message}`);
      if (risk !== 'view') {
        L.remember(update); // told "not done": never run it later either
        await this.send(`⚠️ I couldn't save to disk, so I didn't ${commandLabel(record).run}. Nothing was done.\nCheck that the disk isn't full, then send it again.`).catch(() => {});
        return;
      }
      return fn(); // showing something is safe without the log
    }
    try {
      return await fn();
    } finally {
      try {
        L.finish(update);
      } catch (e) {
        this.log.error(`could not save the command log: ${e.message}`);
      }
    }
  }

  async handleUpdate(update) {
    const cq = update.callback_query;
    if (cq) {
      // A button under one of the bot's messages was tapped.
      await this.api('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      if (!this.ownerId || String(cq.from?.id) !== this.ownerId) return;
      const data = String(cq.data ?? '');
      await this.runLogged(update, { type: 'tap', cmd: data }, () => this.onCallback?.(data, cq));
      return;
    }
    const msg = update.message;
    if (!msg?.text || !msg.from) return;
    if (Date.now() / 1000 - msg.date > 120) return; // ignore old commands sent while the bot was off
    const fromId = String(msg.from.id);
    if (!this.ownerId) {
      await this.send(
        `👋 Your Telegram ID is <code>${fromId}</code>\n\nPut this line in the bot's .env file and restart the bot:\n<code>TELEGRAM_OWNER_ID=${fromId}</code>`,
        { chatId: msg.chat.id },
      );
      return;
    }
    if (fromId !== this.ownerId) {
      this.log.warn(`Ignored a message from Telegram user ${fromId} (not the owner)`);
      return;
    }
    const text = msg.text.trim();
    if (!text.startsWith('/')) {
      await this.runLogged(update, { type: 'typed', cmd: 'text', args: [text] }, () => this.onCommand?.('text', [text], msg));
      return;
    }
    const [head, ...args] = text.split(/\s+/);
    const cmd = head.slice(1).split('@')[0].toLowerCase();
    await this.runLogged(update, { type: 'typed', cmd, args }, () => this.onCommand?.(cmd, args, msg));
  }
}
