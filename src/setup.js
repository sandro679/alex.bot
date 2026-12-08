// The first-run setup screen's logic: checks each key and finds your Telegram ID for you.

import { Telegram } from './telegram.js';
import { Rpc } from './rpc.js';
import { Jupiter } from './jupiter.js';
import { SOL_MINT, USDC_MINT } from './parse.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const heliusRpcUrl = (key) => `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;

export class SetupWizard {
  constructor({ telegramApiBase = 'https://api.telegram.org', rpcUrlForKey = heliusRpcUrl, jupiterBaseUrl, initial = {}, log = console } = {}) {
    this.telegramApiBase = telegramApiBase;
    this.rpcUrlForKey = rpcUrlForKey;
    this.jupiterBaseUrl = jupiterBaseUrl;
    this.log = log;
    this.s = {
      telegramToken: initial.telegramToken || '',
      botUsername: '',
      telegramOk: false,
      ownerId: initial.ownerId || '',
      ownerName: '',
      candidate: null,
      heliusKey: initial.heliusKey || '',
      heliusOk: false,
      jupiterKey: initial.jupiterKey || '',
      jupiterOk: false,
      jupiterSkipped: false,
      solPrice: null,
    };
    this.capturing = false;
    this.offset = 0;
    this.greeted = new Set();
    this.locked = null;
  }

  /**
   * S: closes the helper for good (the app is set up, running, or stopped safely). Stops the message
   * loop and drops the Telegram client; from then on every check throws before any network call or
   * any change to the helper's memory. There is no unlock: a new first-run start makes a new helper.
   */
  lock(reason = 'configured') {
    this.locked = reason;
    this.capturing = false;
    this.tg = null;
  }

  /** Throws when locked. The message names no submitted value. */
  assertOpen() {
    if (this.locked) throw Object.assign(new Error("Setup isn't available now: Alex Bot is already set up or stopped safely."), { status: 409 });
  }

  /** What the setup screen shows (never includes the keys themselves). */
  view() {
    const s = this.s;
    return {
      telegram: { ok: s.telegramOk, username: s.botUsername, hasToken: !!s.telegramToken },
      owner: { ok: !!s.ownerId && s.telegramOk, name: s.ownerName },
      candidate: s.candidate,
      helius: { ok: s.heliusOk, hasKey: !!s.heliusKey },
      jupiter: { ok: s.jupiterOk, skipped: s.jupiterSkipped, solPrice: s.solPrice },
      ready: this.ready(),
    };
  }

  ready() {
    const s = this.s;
    return s.telegramOk && !!s.ownerId && s.heliusOk && (s.jupiterOk || s.jupiterSkipped);
  }

  /** Re-checks keys that were already in .env (e.g. setup was stopped half way). */
  async resume() {
    this.assertOpen();
    if (this.s.telegramToken) await this.checkTelegram(this.s.telegramToken).catch(() => {});
    if (this.s.heliusKey) await this.checkHelius(this.s.heliusKey).catch(() => {});
    if (this.s.jupiterKey) await this.checkJupiter(this.s.jupiterKey).catch(() => {});
  }

  async checkTelegram(token) {
    this.assertOpen();
    const t = String(token ?? '').trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) throw new Error('That doesn\'t look like a bot token. It should look like 123456789:AAH... (copy the whole line BotFather sent).');
    const tg = new Telegram({ token: t, apiBase: this.telegramApiBase, log: this.log });
    let me;
    try {
      me = await tg.api('getMe');
    } catch (e) {
      throw new Error(/Unauthorized|401/.test(e.message) ? 'Telegram says this token is wrong. Copy it again from @BotFather.' : e.message);
    }
    this.assertOpen(); // locked while Telegram answered: keep nothing
    if (t !== this.s.telegramToken) {
      this.s.ownerId = '';
      this.s.ownerName = '';
      this.s.candidate = null;
    }
    this.s.telegramToken = t;
    this.s.telegramOk = true;
    this.s.botUsername = me.username;
    this.tg = tg;
    if (!this.s.ownerId) this.startCapture();
    return { username: me.username };
  }

  /** Waits for the first message to the bot, so we learn the owner's Telegram ID. */
  startCapture() {
    if (this.capturing || this.locked) return;
    this.capturing = true;
    (async () => {
      while (this.capturing && this.tg && !this.locked) {
        try {
          const updates = await this.tg.api('getUpdates', { offset: this.offset, timeout: 20, allowed_updates: ['message'] }, 30_000);
          if (this.locked) break;
          for (const u of updates) {
            if (this.locked) break;
            this.offset = u.update_id + 1;
            const m = u.message;
            if (!m?.from || m.chat?.type !== 'private' || m.from.is_bot) continue;
            const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || 'Telegram user';
            this.s.candidate = { id: String(m.from.id), name, username: m.from.username || null };
            if (!this.greeted.has(m.from.id)) {
              this.greeted.add(m.from.id);
              await this.tg.send('👋 Got it! Now go back to the Alex Bot setup screen on your computer and click <b>"That\'s me"</b>.', { chatId: m.chat.id });
            }
          }
        } catch (e) {
          if (!this.capturing) break;
          this.log.warn(`Setup (Telegram): ${e.message}`);
          await sleep(3000);
        }
      }
    })();
  }

  confirmOwner(id) {
    this.assertOpen();
    const c = this.s.candidate;
    if (!c || String(id) !== c.id) throw new Error('Send a message to your bot first, then click "That\'s me".');
    this.s.ownerId = c.id;
    this.s.ownerName = c.username ? `${c.name} (@${c.username})` : c.name;
    return { name: this.s.ownerName };
  }

  async checkHelius(key) {
    this.assertOpen();
    const k = String(key ?? '').trim();
    if (k.length < 10) throw new Error('Paste the whole Helius API key (it looks like a long code with dashes).');
    try {
      await new Rpc(this.rpcUrlForKey(k), { log: this.log }).getHealth();
    } catch (e) {
      throw new Error(/401|403|api key|unauthorized/i.test(`${e.code} ${e.message}`) ? 'Helius says this key is wrong. Copy it again from dashboard.helius.dev → API Keys.' : e.message);
    }
    this.assertOpen(); // locked while Helius answered: keep nothing
    this.s.heliusKey = k;
    this.s.heliusOk = true;
    return { ok: true };
  }

  async checkJupiter(key) {
    this.assertOpen();
    const k = String(key ?? '').trim();
    let out;
    try {
      out = await new Jupiter({ apiKey: k, baseUrl: this.jupiterBaseUrl }).quoteOut(SOL_MINT, USDC_MINT, 1_000_000_000n);
    } catch (e) {
      throw new Error(/401|403|key/i.test(e.message) ? 'Jupiter says this key is wrong. Copy it again from developers.jup.ag/portal.' : e.message);
    }
    this.assertOpen(); // locked while Jupiter answered: keep nothing
    this.s.solPrice = Number(out) / 1e6;
    this.s.jupiterKey = k;
    this.s.jupiterOk = true;
    this.s.jupiterSkipped = false;
    return { solPrice: this.s.solPrice };
  }

  skipJupiter() {
    this.assertOpen();
    this.s.jupiterSkipped = true;
  }

  envValues() {
    return {
      TELEGRAM_BOT_TOKEN: this.s.telegramToken,
      TELEGRAM_OWNER_ID: this.s.ownerId,
      HELIUS_API_KEY: this.s.heliusKey,
      JUPITER_API_KEY: this.s.jupiterKey,
    };
  }

  /** Stops listening for Telegram messages and marks the ones we saw as read. */
  async stop() {
    this.capturing = false;
    if (this.tg && this.offset) await this.tg.api('getUpdates', { offset: this.offset, timeout: 0 }).catch(() => {});
  }
}
