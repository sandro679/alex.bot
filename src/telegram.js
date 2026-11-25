// Minimal Telegram Bot API client: long-polls for your commands and sends you alerts.
// Only the owner (TELEGRAM_OWNER_ID) can control the bot; everyone else is ignored.

import { netFetch } from './net.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  async handleUpdate(update) {
    const cq = update.callback_query;
    if (cq) {
      // A button under one of the bot's messages was tapped.
      await this.api('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
      if (!this.ownerId || String(cq.from?.id) !== this.ownerId) return;
      await this.onCallback?.(String(cq.data ?? ''), cq);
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
      await this.onCommand?.('text', [text], msg);
      return;
    }
    const [head, ...args] = text.split(/\s+/);
    const cmd = head.slice(1).split('@')[0].toLowerCase();
    await this.onCommand?.(cmd, args, msg);
  }
}
