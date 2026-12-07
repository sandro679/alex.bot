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
    if (this.s.telegramToken) await this.checkTelegram(this.s.telegramToken).catch(() => {});
    if (this.s.heliusKey) await this.checkHelius(this.s.heliusKey).catch(() => {});
    if (this.s.jupiterKey) await this.checkJupiter(this.s.jupiterKey).catch(() => {});
  }

  async checkTelegram(token) {
    const t = String(token ?? '').trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(t)) throw new Error('That doesn\'t look like a bot token. It should look like 123456789:AAH... (copy the whole line BotFather sent).');
    const tg = new Telegram({ token: t, apiBase: this.telegramApiBase, log: this.log });
    let me;
    try {
      me = await tg.api('getMe');
    } catch (e) {
      throw new Error(/Unauthorized|401/.test(e.message) ? 'Telegram says this token is wrong. Copy it again from @BotFather.' : e.message);
    }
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
    if (this.capturing) return;
    this.capturing = true;
    (async () => {
      while (this.capturing && this.tg) {
        try {
          const updates = await this.tg.api('getUpdates', { offset: this.offset, timeout: 20, allowed_updates: ['message'] }, 30_000);
          for (const u of updates) {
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
    const c = this.s.candidate;
    if (!c || String(id) !== c.id) throw new Error('Send a message to your bot first, then click "That\'s me".');
    this.s.ownerId = c.id;
    this.s.ownerName = c.username ? `${c.name} (@${c.username})` : c.name;
    return { name: this.s.ownerName };
  }

  async checkHelius(key) {
    const k = String(key ?? '').trim();
    if (k.length < 10) throw new Error('Paste the whole Helius API key (it looks like a long code with dashes).');
    try {
      await new Rpc(this.rpcUrlForKey(k), { log: this.log }).getHealth();
    } catch (e) {
      throw new Error(/401|403|api key|unauthorized/i.test(`${e.code} ${e.message}`) ? 'Helius says this key is wrong. Copy it again from dashboard.helius.dev → API Keys.' : e.message);
    }
    this.s.heliusKey = k;
    this.s.heliusOk = true;
    return { ok: true };
  }

  async checkJupiter(key) {
    const k = String(key ?? '').trim();
    try {
      const out = await new Jupiter({ apiKey: k, baseUrl: this.jupiterBaseUrl }).quoteOut(SOL_MINT, USDC_MINT, 1_000_000_000n);
      this.s.solPrice = Number(out) / 1e6;
    } catch (e) {
      throw new Error(/401|403|key/i.test(e.message) ? 'Jupiter says this key is wrong. Copy it again from developers.jup.ag/portal.' : e.message);
    }
    this.s.jupiterKey = k;
    this.s.jupiterOk = true;
    this.s.jupiterSkipped = false;
    return { solPrice: this.s.solPrice };
  }

  skipJupiter() {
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
