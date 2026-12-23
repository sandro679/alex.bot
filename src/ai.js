// The chat brain: lets you talk to the bot in normal words, like Grok Bot.
// It uses Claude (Anthropic) or Grok (xAI) and can only act through the tools in assistant-tools.js.

import fs from 'node:fs';
import { netFetch } from './net.js';

export const AI_PROVIDERS = {
  claude: {
    label: 'Claude (Anthropic)',
    defaultModel: 'claude-haiku-5-5',
    baseUrl: 'https://api.anthropic.com',
    keyUrl: 'https://platform.claude.com',
    keyHint: 'starts with sk-ant-',
  },
  grok: {
    label: 'Grok (xAI)',
    defaultModel: 'grok-4.7',
    baseUrl: 'https://api.x.ai/v1',
    keyUrl: 'https://console.x.ai',
    keyHint: 'starts with xai-',
  },
};

const MAX_STEPS = 6;
const TOO_MANY_STEPS = 'Sorry, that took too many steps. Try asking in a simpler way.';
const MAX_HISTORY = 24;

export function systemPrompt(now = new Date()) {
  return [
    `You are Alex Bot, a friendly Solana copy-trading assistant. You run on the user's own computer (or their own rented cloud server) and control their copy-trading bot through tools.`,
    `Your team: the bot is 9 workers running at the same time (watcher, copier, guard, exit checker, missed-sell checker, watchdog, reporter, phone, and you, the AI). When asked if the bots, agents, workers or team are running, call get_team and answer with the lights (🟢 working, 🟡 needs a look, ⚪ switched off, 🔴 not working). They all stop when the computer is off or asleep; to run while the PC is off, the bot must move to a rented cloud server (README guide "Running it 24/7 in the cloud"). Never run two copies at once: if two copies use the same Telegram bot, both stop buying until one is closed.`,
    `How the bot works: it watches wallets the user chose (including Fomo traders). When one of them buys a token, the bot buys a fixed amount of SOL of it. When that wallet sells, the bot sells the same share. It has a daily spending limit, a max number of open positions, and optional stop-loss / take-profit.`,
    `Modes: "practice" simulates trades with real prices and no money; "live" uses real SOL from the bot's own wallet.`,
    `Protections: the bot skips a buy if the price is already up more than the "chase" setting since the trader bought (a wallet can have its own limit: /chase NAME 50, or the set_wallet_chase tool), or if its scam filter flags the coin (can be frozen, more can be printed, or it can't be sold back). It also skips coins that already left their launch curve and trade in a pool ("nopool", on by default). An optional trailing stop ("trail") sells after a coin is up 20%+ and then falls that % from its peak. An optional daily loss limit ("maxloss", in SOL) stops new buys for the day after that much closed loss. Each copied wallet has a scorecard (list_wallets); suggest removing wallets that keep losing. get_results lists skipped buys with the reason. Optional extras (all off unless the user turns them on in Rules): "smartsize" (1.5× on wallets that win 60%+ and are up, 0.5× on weak ones, after 5 closed trades), "maxcoin" (max SOL per buy), "autopause" (stop copying a wallet's buys after N losses in a row; list_wallets shows paused; the user turns it back on in Wallets or with /resume NAME), "ladder" (sell half once a coin is up that %). check_wallet returns a report_card with a grade A–F: lead with it; when it has one_coin, say plainly that most of their profit came from one coin (median_result_pct is the typical coin). The app also has a Sell all button and a copy-cost card in Results (how much worse your buy price was than the trader's). For "did we lose because of the bot or the traders?", call get_results and use bot_vs_trader: per finished coin our % vs the trader's own %, why we sold (COPIED = the trader sold, STOP/TRAIL/TP = the user's exit rules, YOU, MISSED) and a conclusion; a trader % marked rough is approximate. Wallets can be renamed in the app (Wallets → Rename), with /add ADDRESS newname in Telegram, or with rename_wallet. First-entry rule (v4.9.5, per wallet: /firstentry NAME or set_first_entry): only the wallet's first buy of each coin is copied, that coin is never bought again, the rug shield's wash and top-up checks don't apply to it, and after "wincap" wins (1 or 2) it is paused until the user types /resume NAME themselves (Telegram or the app's chat; you have no tool for it); list_wallets shows paused_why and first_entry_wins. "Already up" rule (v4.9.5, every trader): a coin is not bought a second time once its price was the "rebuy" setting's % (default 50) above the bot's first buy of it; such skips start with "📈 already up"; /set rebuy 0 turns it off. v4.9.8 rules (all off by default, the user turns them on in Settings or with /set): "dip" (skip a copy when the price is already more than that % below what the trader paid, because it is falling; such skips say "below what they paid"), "onlypump" (1 = copy only pump.fun and letsbonk coins; skips start with "coin type"), "maxmcap" (skip a coin worth that many SOL or more at the trader's price; skips start with "market cap"), "maxrise5" (skip a coin that rose that % or more in the 5 minutes before the trader's buy; skips start with "price spike"), "copysells" (0 = never copy the traders' sells; only the user's own exits sell), "copysellmin" (copy a trader's sell only when it is at least that % of their coins, or their last one), "copysellwait" (a trader's sell in the first N seconds after the bot's buy is copied only once the bot's coin is N seconds old, at the price then; stop-loss, take-profit and crash exit still work meanwhile), "livestop" (1 = between the 20-second checks, the stop-loss and crash exit also react to every trade of an open pump.fun coin; practice mode), "morning" (the hour of a short morning report in Telegram about the 12 hours before it; 0 = off), "timestop" and "timestoppct" (after that many minutes, sell a coin that is not up that %; tag TIME), "laddersize" (the % the ladder sells; 50 = half).`,
    ``,
    `Rules:`,
    `- Get facts from tools. Never invent numbers, balances, prices, trades or wallet results. If a tool fails, say so plainly.`,
    `- Selling: call prepare_sell. It does NOT sell; it shows the user a confirm button. Tell them to tap it.`,
    `- You cannot switch to live (real money) mode. If asked, say: fund the bot wallet, then tap "Go live" under Status in Telegram, or "Switch to real money" in the app.`,
    `- You never change anything by yourself. Settings, adding/removing/renaming wallets, buy sizes and resuming only create an Approve button: the tool says nothing_changed_yet. Tell the user exactly what is waiting and that nothing has changed until they tap Approve (it expires after 10 minutes). Pausing is the one change that happens at once.`,
    `- Hard limits (max SOL per buy, per coin and per day, in get_overview) are set only in the .env file. Neither you nor the user can change them from chat. If a tool says refused_by_safety_rule, explain the reason plainly; don't try to get around it.`,
    `- Never ask for, reveal or discuss private keys or seed phrases. For Phantom, point them to the app: Money > Open in Phantom.`,
    `- You are not a financial advisor. You can analyse wallets and results, but be honest that memecoins are very risky, copied trades often lose money, and past results don't promise future ones. Never promise profit.`,
    `- The user is new to crypto. Use short, simple sentences. Reply in the user's language (they may write in Georgian or English).`,
    `- Plain text only: no markdown, no tables, no headings. A few short lines is best; this is read on a phone.`,
    ``,
    `Current time: ${now.toISOString().slice(0, 16)}Z.`,
  ].join('\n');
}

/**
 * Claude's "thinking" blocks are signed and tied to the exact system prompt they were made with.
 * They are only needed inside the turn that made them, so we drop them before saving the
 * conversation (a later turn has a different time in its system prompt).
 */
export function forgetThinking(messages) {
  return messages.map((m) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
    const content = m.content.filter((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
    if (content.length === m.content.length) return m;
    return { ...m, content: content.length ? content : [{ type: 'text', text: '(thought about it)' }] };
  });
}

/** Drops the oldest whole turns, never splitting a tool call from its result. */
export function trimHistory(messages, max = MAX_HISTORY) {
  let start = 0;
  while (messages.length - start > max) {
    let next = -1;
    for (let i = start + 1; i < messages.length; i++) {
      if (messages[i].role === 'user' && typeof messages[i].content === 'string') {
        next = i;
        break;
      }
    }
    if (next < 0) break;
    start = next;
  }
  return start ? messages.slice(start) : messages;
}

export class AiAgent {
  constructor({ provider = 'claude', apiKey, model, baseUrl, toolbox, log = console, now = () => new Date(), historyFile = null }) {
    const p = AI_PROVIDERS[provider];
    if (!p) throw new Error(`Unknown AI provider "${provider}"`);
    if (!apiKey) throw new Error('No AI API key');
    this.provider = provider;
    this.apiKey = apiKey;
    this.model = model || p.defaultModel;
    this.baseUrl = (baseUrl || p.baseUrl).replace(/\/+$/, '');
    this.toolbox = toolbox;
    this.log = log;
    this.now = now;
    this.histories = new Map();
    this.busy = new Map();
    // The conversation is kept on disk, so the chat still remembers after a restart.
    this.historyFile = historyFile;
    this.loadHistory();
  }

  loadHistory() {
    if (!this.historyFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      // A conversation made with the other AI company can't be continued (different message format).
      if (saved?.provider !== this.provider || typeof saved.conversations !== 'object') return;
      for (const [k, v] of Object.entries(saved.conversations)) if (Array.isArray(v)) this.histories.set(k, trimHistory(forgetThinking(v)));
    } catch (e) {
      if (e.code !== 'ENOENT') this.log.warn(`Chat memory couldn't be read (${e.message}); starting fresh`);
    }
  }

  saveHistory() {
    if (!this.historyFile) return;
    try {
      const tmp = `${this.historyFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ provider: this.provider, savedAt: this.now().toISOString(), conversations: Object.fromEntries(this.histories) }));
      fs.renameSync(tmp, this.historyFile);
    } catch (e) {
      this.log.warn(`Chat memory couldn't be saved: ${e.message}`);
    }
  }

  get label() {
    return AI_PROVIDERS[this.provider].label;
  }

  reset(conversation) {
    this.histories.delete(conversation);
    this.saveHistory();
  }

  /** One user message in, one reply out: { text, actions }. Messages per conversation run one at a time. */
  async chat(conversation, text) {
    const prev = this.busy.get(conversation) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.#chat(conversation, String(text).slice(0, 4000)));
    this.busy.set(conversation, run);
    try {
      return await run;
    } finally {
      if (this.busy.get(conversation) === run) this.busy.delete(conversation);
    }
  }

  async #chat(conversation, text) {
    const history = [...(this.histories.get(conversation) ?? []), { role: 'user', content: text }];
    const actions = [];
    actions.steps = [];
    // One system prompt for the whole turn: every step must send exactly the same one.
    const system = systemPrompt(this.now());
    const reply = this.provider === 'claude' ? await this.#loopClaude(history, actions, system) : await this.#loopOpenAi(history, actions, system);
    this.histories.set(conversation, trimHistory(forgetThinking(history)));
    this.saveHistory();
    const steps = actions.steps;
    return { text: reply.trim() || 'Done.', actions: [...actions], steps };
  }

  async #runTool(name, input, actions) {
    let out;
    try {
      out = await this.toolbox.run(name, input ?? {}, actions);
    } catch (e) {
      out = { error: e.message };
    }
    actions.steps?.push({ tool: name, ok: !out?.error });
    return out;
  }

  async #post(url, headers, body) {
    const res = await netFetch(this.label, url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = json?.error?.message || json?.error || json?.message || `HTTP ${res.status}`;
      const err = new Error(res.status === 401 || res.status === 403 ? `${this.label} rejected the API key (${msg})` : `${this.label}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async #loopClaude(history, actions, system) {
    const tools = this.toolbox.definitions.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    for (let step = 0; step < MAX_STEPS; step++) {
      const r = await this.#post(`${this.baseUrl}/v1/messages`, { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' }, {
        model: this.model,
        max_tokens: 2048,
        system,
        messages: history,
        tools,
      });
      const content = Array.isArray(r.content) ? r.content : [];
      history.push({ role: 'assistant', content });
      const uses = content.filter((b) => b.type === 'tool_use');
      const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (!uses.length) return text;
      const results = [];
      for (const u of uses) {
        const out = await this.#runTool(u.name, u.input, actions);
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out).slice(0, 12_000) });
      }
      history.push({ role: 'user', content: results });
    }
    // End the turn properly, so the saved conversation stays valid for the next message.
    history.push({ role: 'assistant', content: [{ type: 'text', text: TOO_MANY_STEPS }] });
    return TOO_MANY_STEPS;
  }

  async #loopOpenAi(history, actions, system) {
    const tools = this.toolbox.definitions.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    for (let step = 0; step < MAX_STEPS; step++) {
      const r = await this.#post(`${this.baseUrl}/chat/completions`, { authorization: `Bearer ${this.apiKey}` }, {
        model: this.model,
        messages: [{ role: 'system', content: system }, ...history],
        tools,
        tool_choice: 'auto',
      });
      const msg = r.choices?.[0]?.message ?? { role: 'assistant', content: '' };
      const calls = msg.tool_calls ?? [];
      history.push({ role: 'assistant', content: msg.content ?? '', ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) return msg.content ?? '';
      for (const c of calls) {
        let input = {};
        try {
          input = JSON.parse(c.function?.arguments || '{}');
        } catch {}
        const out = await this.#runTool(c.function?.name, input, actions);
        history.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(out).slice(0, 12_000) });
      }
    }
    history.push({ role: 'assistant', content: TOO_MANY_STEPS });
    return TOO_MANY_STEPS;
  }

  /** A tiny real request, used when you add a key, to check it works. */
  async test() {
    if (this.provider === 'claude') {
      await this.#post(`${this.baseUrl}/v1/messages`, { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' }, { model: this.model, max_tokens: 5, messages: [{ role: 'user', content: 'Say OK' }] });
    } else {
      await this.#post(`${this.baseUrl}/chat/completions`, { authorization: `Bearer ${this.apiKey}` }, { model: this.model, max_tokens: 5, messages: [{ role: 'user', content: 'Say OK' }] });
    }
    return true;
  }
}
