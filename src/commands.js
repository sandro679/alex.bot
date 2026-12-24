// Everything you can do from Telegram: typed commands and tap buttons.

import { randomBytes } from 'node:crypto';
import { SETTINGS, parseSetting, VERSION } from './config.js';
import { isAddress } from './base58.js';
import { esc, short, fmtSol, fmtSigned, pct, ago, chartLink, accountLink, tokenName, modeLabel } from './format.js';
import { moneyLine } from './ui/money.js';
import { MODES } from './trader.js';
import { teamText } from './team.js';
import { tripView, vsSummary, vsSentence } from './vs.js';
import { LIVE_LOCK, SWITCH_REFUSAL, SALE_REFUSAL, liveLocked, useAlertButton, alertButton, safetyStatus, holdText } from './wallet-identity.js';
import { runSellAll, busyText, describe, label } from './sell-all.js';
import { STOP_RULES, MANUAL_CONFIRM_MS } from './emergency.js';

const MAX_WALLETS = 25;
const btn = (text, data) => ({ text, callback_data: data });
const inline = (rows) => ({ inline_keyboard: rows.filter((r) => r.length) });
const modeKey = (mode) => (mode === 'live' ? 'l' : 'p');
const MODE_OF = { p: 'practice', l: 'live' };

/** The always-visible buttons at the bottom of the chat. */
export const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: '📊 Positions' }, { text: '💰 Results' }],
    [{ text: '👛 Wallets' }, { text: '⚙️ Settings' }],
    [{ text: '🤖 Team' }, { text: 'ℹ️ Status' }, { text: '❓ Help' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

const KEYBOARD_COMMANDS = [
  ['positions', 'positions'],
  ['results', 'pnl'],
  ['wallets', 'wallets'],
  ['settings', 'settings'],
  ['status', 'status'],
  ['team', 'team'],
  ['help', 'help'],
];

// For the Telegram command log (telegram.js): commands that only show something. After a crash
// they may be shown again; everything else ('action') is never repeated automatically.
const VIEW_COMMANDS = new Set(['start', 'help', 'status', 'positions', 'wallets', 'settings', 'pnl', 'today', 'team', 'wallet']);
const VIEW_TAPS = new Set(['v', 's?', 's-', 'x', 'live?', 'sa?', 'rm?', 'sc-']);

// Sell confirmations (Stage C): each "✅ Yes, sell" button points to a record holding the exact coin
// addresses it was created for. A record works once; after 24 hours it is gone.
const CONFIRM_KEEP_MS = 24 * 60 * 60 * 1000;
const CONFIRM_KEEP_MAX = 50;
// L19 (R1.3): a confirmation is bound to the exact position (mode, coin, openedAt, buyTx), so a stale
// button can never sell a newly opened position of the same coin.
const coinOf = (p) => ({ mint: p.mint, ...(p.symbol ? { symbol: p.symbol } : {}), ...(p.openedAt != null ? { openedAt: p.openedAt } : {}), ...(p.buyTx ? { buyTx: p.buyTx } : {}) });
/** Is this coin record bound to exactly this open position? */
const samePosition = (c, pos) => !!pos && c.openedAt != null && c.openedAt === pos.openedAt && (c.buyTx ?? null) === (pos.buyTx ?? null);
/** "$PEPE (Abc1…xyz9)" in HTML: the symbol and the address, so the coin is unmistakable. */
const coinName = (c) => `${c.symbol ? `$${esc(c.symbol)}` : 'a coin'} (<code>${short(c.mint)}</code>)`;
const coinNames = (coins) => coins.map(coinName).join(', ');

// Stage D: what may run again after an interruption, and what only reduces risk.
const RERUNNABLE = new Set(['pause', 'resume', 'set', 'size', 'rename', 'add', 'remove', 'practice', 'stop', 'firstentry', 'chase', 'pools', 'mcap', 'takeprofit']);
const STOP_NOT_LIFTED = '🛑 The emergency stop is on. /resume and ▶️ Resume buys don\'t lift it: tap ▶️ Resume automatic trading… and confirm (two taps).';
const MANUAL_SALE_NOTE = '🛑 <i>The emergency stop is on. This is a manual sale of this one position; the button works once, within 10 minutes.</i>';
const SAFETY = { pause: 'paused', practice: 'mode' }; // re-applied after an interruption even when old
const FRESH_MS = 120_000; // typed commands older than this, sent while the bot was off, are not run
const TAP_LABELS = { estop: '🛑 Emergency stop', 'pause:1': '⏸ Pause buys', 'pause:0': '▶️ Resume buys', 'mode:p': '🧪 Back to practice', 'live!': '✅ Yes, use real money' };

/** 'view' if the command only shows something, otherwise 'action'. type: 'typed' | 'tap'. */
export function riskOf(type, cmd, args = []) {
  if (type === 'tap') return VIEW_TAPS.has(String(cmd).split(':')[0]) ? 'view' : 'action';
  if (VIEW_COMMANDS.has(cmd)) return 'view';
  if (cmd === 'live' && String(args[0] ?? '').toUpperCase() !== 'CONFIRM') return 'view';
  if (cmd === 'text') {
    // Same rule as Commands.text(): a short keyboard word opens that screen.
    const raw = String(args[0] ?? '').trim();
    const word = KEYBOARD_COMMANDS.find(([w]) => raw.toLowerCase().includes(w));
    if (word && raw.length < 20 && VIEW_COMMANDS.has(word[1])) return 'view';
  }
  return 'action';
}

/** One-tap choices on the settings screen. */
const PRESETS = [
  ['buy', 'Buy', [0.05, 0.1, 0.25, 0.5], (v) => `${v}`],
  ['daily', 'Day', [0.5, 1, 2, 5], (v) => `${v}`],
  ['maxpos', 'Max', [3, 5, 10], (v) => `${v}`],
  ['sl', 'SL', [0, 30, 50], (v) => (v ? `${v}%` : 'off')],
  ['tp', 'TP', [0, 100, 300], (v) => (v ? `${v}%` : 'off')],
  ['chase', 'Chase', [0, 15, 30], (v) => (v ? `+${v}%` : 'off')],
  ['trail', 'Trail', [0, 25, 40], (v) => (v ? `${v}%` : 'off')],
  ['safety', 'Scam filter', [1, 0], (v) => (v ? 'on' : 'off')],
  ['maxloss', 'Loss limit', [0, 0.3, 0.5], (v) => (v ? `${v} SOL` : 'off')],
  ['ladder', 'Sell half at', [0, 100, 200], (v) => (v ? `+${v}%` : 'off')],
  ['autopause', 'Pause after', [0, 3, 5], (v) => (v ? `${v} losses` : 'off')],
  ['maxcoin', 'Max per coin', [0, 0.25, 0.5], (v) => (v ? `${v} SOL` : 'off')],
  ['smartsize', 'Smart size', [1, 0], (v) => (v ? 'on' : 'off')],
];

const GRADE_ICON = { A: '🟢', B: '🟢', C: '🟡', D: '🟠', F: '🔴', '?': '⚪' };

/** The report card as a Telegram message. */
export function reportCardText(address, r) {
  const c = r.report_card ?? { grade: '?', verdict: r.error ?? 'Could not check this wallet.', reasons: [] };
  const icon = { good: '✅', bad: '⚠️', info: '•' };
  const facts = [];
  if (c.finished) facts.push(`${c.finished} finished trade${c.finished === 1 ? '' : 's'}${c.win_rate != null ? ` (won ${c.win_rate}%)` : ''}`);
  if (c.avg_result_pct != null) facts.push(`avg ${c.avg_result_pct >= 0 ? '+' : ''}${c.avg_result_pct}% per coin`);
  if (c.median_result_pct != null && (c.one_coin || Math.sign(c.median_result_pct) !== Math.sign(c.avg_result_pct ?? 0))) facts.push(`typical coin ${c.median_result_pct >= 0 ? '+' : ''}${c.median_result_pct}%`);
  if (r.looked_back_hours != null) facts.push(`last ${r.looked_back_hours} h`);
  return [
    `🔍 <b>Report card</b> · <a href="${accountLink(address)}">${short(address)}</a>`,
    `${GRADE_ICON[c.grade] ?? '⚪'} Grade <b>${c.grade}</b>: ${esc(c.verdict)}`,
    ...c.reasons.map((x) => `${icon[x.kind] ?? '•'} ${esc(x.text)}`),
    facts.length ? `\n${facts.join(' · ')}` : '',
    c.money ? esc(moneyLine(c.money)) : '',
    c.confidence ? `Confidence: ${c.confidence}` : '',
    `<i>Rough: based only on their recent Solana trades. Past results don't promise future ones.</i>`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** v4.16.0: a wallet's own take-profit in words. */
const exitText = (r) => (r.share >= 100 ? `take-profit +${r.at}%` : `sells ${r.share}% at +${r.at}%, the rest when it sells${r.trail > 0 ? ` or ${r.trail}% below the peak` : ''}`);

export class Commands {
  constructor({ trader, tg, keypair, rpc, stream, log = console, getAi = () => null, getBot = () => null }) {
    this.getAi = getAi;
    this.getBot = getBot;
    this.trader = trader;
    this.tg = tg;
    this.keypair = keypair;
    this.rpc = rpc;
    this.stream = stream;
    this.log = log;
  }

  teamView() {
    const bot = this.getBot();
    return { text: bot ? teamText(bot, Date.now(), esc) : 'Starting up…', markup: inline([[btn('🔄 Refresh', 'v:team')]]) };
  }

  reply(text, replyMarkup) {
    return this.tg.send(text, { replyMarkup });
  }

  async show(viewPromise) {
    const v = await viewPromise;
    return this.reply(v.text, v.markup);
  }

  // ------------------------------------------------------------ typed commands

  async handle(cmd, args) {
    const handlers = {
      start: () => (this.getAi()?.reset('telegram'), this.show(this.helpView())),
      help: () => this.show(this.helpView()),
      status: () => this.show(this.statusView()),
      positions: () => this.show(this.positionsView()),
      wallets: () => this.show(this.walletsView()),
      settings: () => this.show(this.settingsView()),
      pnl: () => this.show(this.pnlView()),
      today: () => this.show({ text: this.trader.todayText(), markup: inline([[btn('💰 Results', 'v:pnl'), btn('📊 Positions', 'v:pos')]]) }),
      team: () => this.show(this.teamView()),
      add: this.add,
      remove: this.remove,
      size: this.size,
      firstentry: this.firstEntry,
      chase: this.chase,
      pools: (a) => this.coinRule('pools', a), // v4.15.0
      mcap: (a) => this.coinRule('mcap', a),
      takeprofit: this.takeProfit, // v4.16.0
      sell: this.sell,
      pause: this.pause,
      resume: this.resume,
      stop: this.emergencyStopCmd,
      estop: (a) => this.emergencyStopCmd(a, 'Telegram button'), // the 🛑 button, when it arrived while the bot was off
      rename: this.rename,
      check: this.check,
      set: this.set,
      wallet: this.wallet,
      live: this.live,
      practice: this.practice,
      text: this.text,
    };
    const fn = handlers[cmd];
    if (!fn) return this.reply("I don't know that command. Tap ❓ Help to see what I can do.");
    try {
      await fn.call(this, args);
    } catch (e) {
      this.log.error(`/${cmd}: ${e.stack || e.message}`);
      await this.reply(`❌ ${esc(cmd)} failed: ${esc(e.message)}`);
    }
  }

  // ------------------------------------------------------------ button taps

  async handleCallback(data, cq) {
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;
    const edit = async (viewPromise) => {
      const v = await viewPromise;
      await this.tg.edit(chatId, messageId, v.text, v.markup);
    };
    const buttons = (markup) => this.tg.editButtons(chatId, messageId, markup);
    const t = this.trader;
    const [kind, ...rest] = data.split(':');
    try {
      switch (kind) {
        case 'v': {
          const views = { pos: this.positionsView, wal: this.walletsView, set: this.settingsView, st: this.statusView, pnl: this.pnlView, team: this.teamView };
          if (views[rest[0]]) await edit(views[rest[0]].call(this));
          break;
        }
        case 's?': {
          // Sell button: ask first. The "Yes" button is bound to this exact coin and works once.
          const [m, where, mint] = rest;
          if (liveLocked(MODE_OF[m])) {
            await buttons(null);
            await this.refuseLiveSale([mint], 'telegram');
            break;
          }
          const pos = t.book(MODE_OF[m])[mint];
          if (!pos) {
            await buttons(null);
            await this.reply('That position is already closed.');
            break;
          }
          const id = this.createConfirm({ mode: MODE_OF[m], coins: [coinOf(pos)], where });
          if (t.emergencyStop()) await this.reply(MANUAL_SALE_NOTE);
          await buttons(inline([[btn(`✅ Yes, sell ${pos.symbol ? `$${pos.symbol}` : 'it'} (opened ${this.openedLabel(pos)})`.slice(0, 64), `sc!:${id}`), btn('✖ No', `sc-:${id}`)]]));
          break;
        }
        case 'sc!': {
          // "✅ Yes, sell": sells exactly the coins this confirmation was created for, once.
          await buttons(null);
          const c = this.confirms()[rest[0]];
          if (!c) {
            await this.reply("This sell button has expired, so I didn't sell anything. Open 📊 Positions to sell.");
            break;
          }
          if (c.usedAt || c.cancelledAt) {
            await this.reply(`${c.cancelledAt ? 'You said no to this sale' : 'This sell button was already used'}, so I didn't sell anything.`);
            break;
          }
          if (!Array.isArray(c.coins) || c.coins.some((x) => x.openedAt == null)) {
            await this.reply("This sell button is from before an update and isn't tied to one position, so I didn't sell anything. Open 📊 Positions to sell.");
            break;
          }
          const why = this.stopRefusesConfirm(c);
          if (why) {
            await this.reply(`🛑 ${why} I didn't sell anything.`);
            break;
          }
          c.usedAt = t.now(); // saved together with the coin addresses, before any sale begins
          const res = await this.sellCoins(c.mode, c.coins, c.all ? 'you sold everything from Telegram' : 'you sold it from Telegram', { all: !!c.all, scope: 'bound' });
          if (res.refused) delete c.usedAt; // nothing was saved and nothing sold: the button may be tried again
          if (c.where === 'l') await edit(this.positionsView());
          break;
        }
        case 'sc-': {
          const c = this.confirms()[rest[0]];
          if (c && !c.usedAt) {
            c.cancelledAt = t.now();
            t.store.save();
          }
          const one = c?.coins?.length === 1 && !c.all ? c.coins[0] : null;
          if (c?.where === 'l') await edit(this.positionsView());
          else await buttons(one && c.where === 'a' && t.book(c.mode)[one.mint] ? inline([[btn('🔴 Sell now', `s?:${modeKey(c.mode)}:a:${one.mint}`)]]) : null);
          break;
        }
        case 's-': {
          const [m, where, mint] = rest;
          if (where === 'l') await edit(this.positionsView());
          else await buttons(t.book(MODE_OF[m])[mint] ? inline([[btn('🔴 Sell now', `s?:${m}:a:${mint}`)]]) : null);
          break;
        }
        case 's!': {
          // A "Yes" button from before Stage C names only a coin, not a position (L19): it never sells.
          // It asks again, bound to the position open now, with its opening time.
          const [m, where, mint] = rest;
          await buttons(null);
          if (liveLocked(MODE_OF[m])) {
            await this.refuseLiveSale([mint], 'telegram');
            break;
          }
          const pos = t.book(MODE_OF[m])[mint];
          if (!pos) {
            await this.reply(`${coinName(this.knownCoin(mint))} is already sold, so I didn't sell anything.`);
            break;
          }
          await this.askToSell(MODE_OF[m], coinOf(pos), 'from an old sell button (I ask again, so the right position is sold)');
          if (where === 'l') await edit(this.positionsView());
          break;
        }
        case 'sa?': {
          // "Sell all": the confirmation lists the exact coins and sells only those.
          const mode = MODE_OF[rest[0]];
          if (liveLocked(mode)) {
            await this.refuseLiveSale(t.positionsList(mode).map((p) => p.mint), 'telegram');
            break;
          }
          const coins = t.positionsList(mode).map(coinOf);
          if (!coins.length) {
            await this.reply(`No open ${mode} positions to sell.`);
            break;
          }
          const id = this.createConfirm({ mode, coins, all: true, where: 'n' });
          await this.reply(
            `Sell all ${coins.length} ${mode} position${coins.length === 1 ? '' : 's'}?\n${coins.map((c) => `• ${coinName(c)}`).join('\n')}\n<i>Only these. A coin bought after this message is not included.</i>`,
            inline([[btn(`✅ Yes, sell these ${coins.length}`, `sc!:${id}`), btn('✖ No', `sc-:${id}`)]]),
          );
          break;
        }
        case 'sa!': {
          // A "Sell all" button from before Stage C: it doesn't say which coins it showed, so it sells nothing.
          await buttons(null);
          await this.reply("This \"Sell all\" button is from before an update, and I can't tell which coins it showed you, so I didn't sell anything. Here are your positions now:");
          await this.show(this.positionsView());
          break;
        }
        case 'add':
          await buttons(null);
          await this.add([rest[0]]);
          break;
        case 'chk':
          await buttons(null);
          await this.check([rest[0]]);
          break;
        case 'wr!':
          t.resumeWallet(rest[0]);
          await edit(this.walletsView());
          break;
        case 'rm?': {
          const name = t.walletName(rest[0]);
          await buttons(inline([[btn(`✅ Yes, stop copying ${name}`.slice(0, 60), `rm!:${rest[0]}`), btn('✖ No', 'v:wal')]]));
          break;
        }
        case 'rm!':
          if (t.state.wallets[rest[0]]) await this.remove([rest[0]]);
          await edit(this.walletsView());
          break;
        case 'set': {
          const r = parseSetting(rest[0], rest[1]);
          if (!r.error) {
            t.state.overrides[r.key] = r.value;
            t.store.save();
          }
          await edit(this.settingsView());
          break;
        }
        case 'pause':
          t.setPaused(rest[0] === '1');
          if (rest[0] === '0' && t.emergencyStop()) await this.reply(STOP_NOT_LIFTED);
          await edit(this.statusView());
          break;
        case 'estop':
          // 4e: one tap, no confirmation (stopping is always safe).
          await this.emergencyStopCmd([], 'Telegram button');
          break;
        case 'es?': {
          // 4e resume, step 1: what resuming would do, and a single-use "Yes" valid for 10 minutes.
          const offer = t.offerResume();
          if (!offer) {
            await this.reply('The emergency stop is not on.');
            break;
          }
          await this.reply(this.resumeOfferText(offer), inline([[btn('✖ Keep the stop on', 'es-')], [btn('✅ Yes, resume all automatic trading', `es!:${offer.id}`)]]));
          break;
        }
        case 'es!': {
          // 4e resume, step 2: only this offer's button, once, within 10 minutes.
          await buttons(null);
          const r = t.resumeFromStop(rest[0]);
          await this.reply(r.ok ? '▶️ <b>Emergency stop lifted.</b> Copy buys, automatic exits and AI actions work again.' : `🛑 ${esc(r.error)}`);
          break;
        }
        case 'es-':
          await buttons(null);
          await this.reply('🛑 OK, the emergency stop stays on.');
          break;
        case 'mode':
          if (rest[0] === 'p' && t.mode !== 'practice') await this.practice();
          await edit(this.statusView());
          break;
        case 'live?':
          await edit(this.liveView());
          break;
        case 'live!': {
          // R1.3: the safety lock refuses live mode until R4. Nothing is checked or switched.
          await this.reply(`🔒 ${SWITCH_REFUSAL}`);
          await edit(this.statusView());
          break;
        }
        case 'lm!':
        case 'lu!': {
          // Mute / unmute alerts for one exact live position (alerts only: never a sale).
          await buttons(null);
          const b = t.state.walletRecovery?.buttons?.[rest[0]];
          const res = useAlertButton(t.state, rest[0], b ? t.book('live')[b.mint] : null, t.now());
          if (!res.ok) {
            await this.reply(res.text);
            break;
          }
          const pos = t.book('live')[res.mint];
          const other = alertButton(t.state, pos, res.action === 'mute' ? 'unmute' : 'mute', t.now());
          t.store.save();
          await this.reply(
            res.action === 'mute' ? `🔕 Alerts muted for ${tokenName(pos)} (live). ${SALE_REFUSAL.split('.')[0]}.` : `🔔 Alerts on again for ${tokenName(pos)} (live). ${SALE_REFUSAL.split('.')[0]}.`,
            inline([[btn(res.action === 'mute' ? '🔔 Unmute alerts' : '🔕 Mute alerts', `${res.action === 'mute' ? 'lu!' : 'lm!'}:${other}`)]]),
          );
          break;
        }
        case 'ap!': {
          // Step 1: your tap on an AI-proposed change. Runs exactly what the button showed, once.
          await buttons(null);
          const tb = this.getBot?.()?.toolbox;
          if (!tb) {
            await this.reply("I can't run this approval right now. Nothing was changed.");
            break;
          }
          const res = await tb.approve(rest[0]);
          await this.reply(res.error ? `✖ ${esc(res.error)}` : `✅ Done: ${esc(res.summary)}.`);
          break;
        }
        case 'ap-':
          await buttons(null);
          await this.reply(this.getBot?.()?.toolbox?.decline(rest[0])?.message ?? "I couldn't find this approval. Nothing was changed.");
          break;
        case 'x':
          await buttons(null);
          break;
        default:
          this.log.warn(`Unknown button: ${data}`);
      }
    } catch (e) {
      this.log.error(`button ${data}: ${e.stack || e.message}`);
      await this.reply(`❌ That didn't work: ${esc(e.message)}`);
    }
  }

  // ------------------------------------------------------------ screens

  helpView() {
    const t = this.trader;
    return {
      text: [
        `🤖 <b>Alex copy-trading bot</b>`,
        `Mode: ${modeLabel(t.mode)}${t.state.paused ? ' · ⏸ paused' : ''}`,
        ``,
        `Use the buttons below 👇`,
        `📊 <b>Positions</b>: what the bot holds, with Sell buttons`,
        `💰 <b>Results</b>: profit so far`,
        `👛 <b>Wallets</b>: who you copy`,
        `⚙️ <b>Settings</b>: trade size, limits, stop-loss`,
        `ℹ️ <b>Status</b>: pause, practice / live`,
        ``,
        this.getAi() ? `💬 <b>Or just talk to me</b>, like: "how am I doing?", "copy this wallet", "is this wallet any good?"` : `<b>To copy a wallet:</b> just paste its address here.`,
        ``,
        `🌙 Every evening I send a short summary of the day. Get it any time with /today.`,
        ``,
        `<i>Typed commands still work too: /add ADDRESS name, /remove name, /sell 1, /sell all, /set buy 0.1, /size NAME 0.2, /chase NAME 50, /rename OLD NEW, /check ADDRESS, /resume NAME, /firstentry NAME, /today, /wallet, /live, /practice, /stop (emergency stop)</i>`,
      ].join('\n'),
      markup: MAIN_KEYBOARD,
    };
  }

  statusView() {
    const t = this.trader;
    const s = t.settings();
    const d = t.daily();
    const lines = [
      `<b>Status</b> · Alex Bot ${VERSION}`,
      `Mode: ${modeLabel(t.mode)}`,
      ...(t.emergencyStop() ? [`🛑 <b>EMERGENCY STOP is on</b> (since ${this.clockLabel(t.emergencyStop().at)}): nothing automatic runs; manual sales one at a time.`] : []),
      `Copying buys: ${t.state.paused ? '⏸ paused (sells still copied)' : '▶️ yes'}`,
      `Live feed: ${this.stream.isOpen() ? '🟢 connected' : '🔴 reconnecting…'}`,
      `Wallets copied: ${Object.keys(t.state.wallets).length}`,
      `Open positions: ${Object.keys(t.book()).length} of max ${s.maxOpenPositions}`,
      `Spent today: ${fmtSol(d.spent[t.mode])} of ${fmtSol(s.dailyLimitSol)} SOL`,
      `Per buy: ${fmtSol(s.buySol)} SOL`,
    ];
    if (this.keypair && t.solBalance != null) lines.push(`Bot wallet: ${fmtSol(Number(t.solBalance) / 1e9)} SOL`);
    if (t.solPriceUsd) lines.push(`SOL price: $${t.solPriceUsd.toFixed(2)}`);
    const safety = safetyStatus(t.state);
    lines.push(`🔒 Safety lock: live positions are watched, not bought or sold.`);
    if (safety.hold) lines.push(`⛔ Wallet check: ${esc(safety.hold.text)}.`);
    if (safety.blockedExits.total) lines.push(`Live sales not made (safety lock): ${safety.blockedExits.total}`);
    if (safety.quarantine) lines.push(`Damaged live entries set aside: ${safety.quarantine.reduce((a, q) => a + q.entries, 0)} (original kept in data/preserved)`);
    return {
      text: lines.join('\n'),
      markup: inline([
        [t.state.paused ? btn('▶️ Resume buys', 'pause:0') : btn('⏸ Pause buys', 'pause:1'), t.mode === 'live' ? btn('🧪 Back to practice', 'mode:p') : btn('💰 Go live…', 'live?')],
        [t.emergencyStop() ? btn('▶️ Resume automatic trading…', 'es?') : btn('🛑 Emergency stop', 'estop'), btn('🔄 Refresh', 'v:st')],
      ]),
    };
  }

  async positionsView() {
    const t = this.trader;
    const blocks = [];
    const rows = [];
    for (const mode of [t.mode, ...MODES.filter((m) => m !== t.mode)]) {
      const list = t.positionsList(mode);
      this.rememberShown(mode, list); // "/sell 2" means #2 on this list
      if (!list.length) {
        if (mode === t.mode) blocks.push(`<b>Open positions</b> · ${modeLabel(mode)}\nNone right now. The bot buys when a wallet you copy buys.`);
        continue;
      }
      const values = await Promise.all(list.map((p) => t.positionValue(p, { maxAgeMs: 10_000 }).catch(() => null)));
      let cost = 0;
      let value = 0;
      const lines = list.map((p, i) => {
        const v = values[i];
        cost += p.costSol;
        value += v ?? p.costSol;
        const change = v != null && p.costSol > 0 ? v / p.costSol - 1 : null;
        return `${i + 1}. ${tokenName(p)}: ${fmtSol(p.costSol)} → ${v != null ? fmtSol(v) : '?'} SOL (<b>${pct(change)}</b>)\n    from ${esc(t.walletName(p.source))} · ${ago(t.now() - p.openedAt)} · <a href="${chartLink(p.mint)}">chart</a>`;
      });
      blocks.push([`<b>Open positions</b> · ${modeLabel(mode)}`, ...lines, `Total: ${fmtSol(cost)} → ${fmtSol(value)} SOL (${fmtSigned(value - cost)})`].join('\n'));
      const m = modeKey(mode);
      if (liveLocked(mode)) {
        blocks[blocks.length - 1] += `\n🔒 ${SALE_REFUSAL.split('.')[0]}.`;
        continue;
      }
      const sellButtons = list.map((p, i) => btn(`🔴 Sell ${i + 1}${p.symbol ? ` $${p.symbol}` : ''}`.slice(0, 30), `s?:${m}:l:${p.mint}`));
      for (let i = 0; i < sellButtons.length; i += 2) rows.push(sellButtons.slice(i, i + 2));
      if (list.length > 1) rows.push([btn(`🔴 Sell all ${mode}`, `sa?:${m}`)]);
    }
    rows.push([btn('🔄 Refresh', 'v:pos')]);
    return { text: blocks.join('\n\n'), markup: inline(rows) };
  }

  walletsView() {
    const t = this.trader;
    const entries = Object.entries(t.state.wallets);
    if (!entries.length) {
      return { text: `👛 You are not copying anyone yet.\n\n<b>To copy a wallet, paste its address here.</b>`, markup: null };
    }
    const lines = entries.map(([addr, w], i) => {
      const open = MODES.reduce((n, m) => n + t.positionsList(m).filter((p) => p.source === addr).length, 0);
      const sc = t.state.walletStats?.[t.mode]?.[addr];
      const closed = sc ? sc.wins + sc.losses : 0;
      const score = sc && (sc.buys || sc.skipped) ? `\n    ${closed ? `${fmtSigned(sc.realizedSol)} SOL · won ${sc.wins}/${closed}` : `${sc.buys} copied, none closed yet`}${sc.skipped ? ` · ${sc.skipped} skipped` : ''}` : '';
      const size = `${w.buySol ? ` · ${w.buySol} SOL per buy` : ''}${w.maxChasePct != null ? ` · price limit +${w.maxChasePct}%` : ''}${w.ownExit ? ` · ${exitText(w.ownExit)}` : ''}${w.noPool != null ? ` · pool coins ${w.noPool ? 'off' : 'on'}` : ''}${w.minMcapSol != null ? ` · market cap from ${w.minMcapSol} SOL` : ''}${w.maxMcapSol != null ? ` · market cap under ${w.maxMcapSol} SOL` : ''}`;
      const why = w.pausedWhy === 'rug' ? 'rug shield' : w.pausedWhy === 'wincap' ? `won ${w.feWins ?? 0} under the first-entry rule` : 'kept losing';
      const paused = w.paused ? ` · ⏸ <b>paused</b> (${why})` : '';
      const fe = w.firstEntry ? ` · 🥇 first entry only · wins ${w.feWins ?? 0}/${t.firstEntryCap()}` : '';
      return `${i + 1}. <b>${esc(w.name)}</b>: <a href="${accountLink(addr)}">${short(addr)}</a>${size}${open ? ` · ${open} open` : ''}${fe}${paused}${score}`;
    });
    const rows = entries.map(([addr, w]) => [...(w.paused ? [btn(`▶ Copy ${w.name} again`.slice(0, 40), `wr!:${addr}`)] : []), btn(`🗑 Stop copying ${w.name}`.slice(0, 40), `rm?:${addr}`)]);
    return { text: [`<b>👛 Wallets you copy</b>`, ...lines, ``, `To add one, paste its address here. To give one its own buy size: <code>/size NAME 0.2</code> · its own price limit: <code>/chase NAME 50</code>`].join('\n'), markup: inline(rows) };
  }

  settingsView() {
    const s = this.trader.settings();
    const lines = Object.entries(SETTINGS).map(([name, def]) => `• ${esc(def.label)}: <b>${s[def.key]}</b>`);
    const rows = PRESETS.map(([name, label, values, fmt]) => {
      const current = s[SETTINGS[name].key];
      return values.map((v) => btn(`${v === current ? '✓ ' : ''}${label} ${fmt(v)}`, `set:${name}:${v}`));
    });
    return {
      text: [`<b>⚙️ Settings</b>`, ...lines, ``, `Tap to change. <i>Buy</i> = SOL per copied buy, <i>Day</i> = max SOL per day, <i>Max</i> = max open positions, <i>SL</i> = stop-loss, <i>TP</i> = take-profit, <i>Chase</i> = skip if the price is already up more than this since the trader bought, <i>Trail</i> = trailing stop (after +20%, sell on this drop from the peak), <i>Scam filter</i> = skip coins that can be frozen, printed or not sold back, <i>Sell half at</i> = take-profit ladder, <i>Pause after</i> = stop copying a wallet after this many losses in a row, <i>Max per coin</i> = biggest buy allowed, <i>Smart size</i> = more on good wallets, less on weak ones.`, `Other values: <code>/set buy 0.3</code>`].join('\n'),
      markup: inline(rows),
    };
  }

  pnlView() {
    const t = this.trader;
    const blocks = [];
    for (const mode of [t.mode, ...MODES.filter((m) => m !== t.mode)]) {
      const s = t.state.stats[mode];
      if (mode !== t.mode && !s.buys) continue;
      const closed = s.wins + s.losses;
      blocks.push(
        [
          `<b>💰 Results</b> · ${modeLabel(mode)}`,
          `Closed profit: <b>${fmtSigned(s.realizedSol)} SOL</b>${t.solPriceUsd ? ` (≈ $${(s.realizedSol * t.solPriceUsd).toFixed(2)})` : ''}`,
          `Buys copied: ${s.buys} · Sells: ${s.sells} · Skipped on purpose: ${s.skipped ?? 0}`,
          `Closed trades: ${closed}${closed ? ` · won ${s.wins}, lost ${s.losses} (${Math.round((s.wins / closed) * 100)}% winners)` : ''}`,
          `Open positions: ${t.positionsList(mode).length}`,
        ].join('\n'),
      );
    }
    // Bot vs trader: was a loss the trader's pick, or the bot (price and exits)?
    const trips = t.state.trips?.[t.mode] ?? [];
    if (trips.length) {
      const lines = trips
        .slice(-5)
        .reverse()
        .map((x) => {
          const v = tripView(x, t.walletName(x.source));
          const name = v.symbol ? `$${esc(v.symbol)}` : short(v.mint);
          return `${name} (${esc(v.name)}, ${v.tag}): you ${pct(v.botPct)} · them ${v.traderPct == null ? '–' : `${v.approx ? '≈' : ''}${pct(v.traderPct)}`} · ${esc(v.verdict)}`;
        });
      blocks.push([`<b>🆚 Bot vs trader</b>`, esc(vsSentence(vsSummary(trips), fmtSigned)), ...lines].join('\n'));
    }
    const recent = t.state.history.slice(-8).reverse();
    if (recent.length) {
      const lines = recent.map((h) => {
        const name = h.symbol ? `$${esc(h.symbol)}` : short(h.mint);
        const extra = h.side === 'sell' ? ` (${fmtSigned(h.pnlSol)})` : '';
        return `${h.side === 'buy' ? '🟢' : '🔴'} ${ago(t.now() - h.t)} ago · ${h.side} ${name} ${fmtSol(h.sol)} SOL${extra}${h.mode === 'practice' ? ' 🧪' : ''}`;
      });
      blocks.push([`<b>Last trades</b>`, ...lines].join('\n'));
    }
    const skips = (t.state.skips ?? []).slice(-3).reverse();
    if (skips.length) {
      const lines = skips.map((k) => `⏭ ${ago(t.now() - k.t)} ago · ${k.symbol ? `$${esc(k.symbol)}` : short(k.mint)}: ${esc(k.reason)}`);
      blocks.push([`<b>Last skipped buys</b>`, ...lines].join('\n'));
    }
    return { text: blocks.join('\n\n'), markup: inline([[btn('📊 Positions', 'v:pos'), btn('🔄 Refresh', 'v:pnl')]]) };
  }

  async liveView() {
    const t = this.trader;
    if (t.mode === 'live') return this.statusView();
    if (LIVE_LOCK) {
      return { text: `🔒 <b>Live mode is locked.</b>\n${SWITCH_REFUSAL}\nLive positions are watched, not bought or sold.`, markup: inline([[btn('✖ Close', 'v:st')]]) };
    }
    const s = t.settings();
    let check;
    try {
      check = await t.liveCheck();
    } catch (e) {
      return { text: `❌ Couldn't read the bot wallet balance: ${esc(e.message)}`, markup: inline([[btn('🔄 Try again', 'live?'), btn('✖ Cancel', 'v:st')]]) };
    }
    if (!check.ok) {
      return {
        text: `❌ The bot wallet has ${fmtSol(check.balanceSol)} SOL. Live mode needs at least ${fmtSol(check.neededSol)} SOL (one buy of ${fmtSol(s.buySol)} plus ${fmtSol(s.solReserve)} kept for fees).\n\nSend SOL from Phantom or an exchange to:\n<code>${check.address}</code>`,
        markup: inline([[btn('🔄 I sent it, check again', 'live?'), btn('✖ Cancel', 'v:st')]]),
      };
    }
    return {
      text: [
        `⚠️ <b>Live mode uses real money.</b>`,
        `The bot will trade with the SOL in its wallet (${fmtSol(check.balanceSol)} SOL now).`,
        `Each copied buy: ${fmtSol(s.buySol)} SOL · Max per day: ${fmtSol(s.dailyLimitSol)} SOL · Max open: ${s.maxOpenPositions}`,
        `Memecoins can go to zero fast. Only use money you can afford to lose.`,
      ].join('\n'),
      markup: inline([[btn('✅ Yes, use real money', 'live!')], [btn('✖ Cancel', 'v:st')]]),
    };
  }

  // ------------------------------------------------------------ actions

  async add(args) {
    const t = this.trader;
    const address = args[0];
    if (!address) return this.reply('Paste the wallet address here, and I will ask if you want to copy it.');
    if (!isAddress(address)) return this.reply("❌ That doesn't look like a Solana wallet address. It should be 32–44 letters and numbers.");
    if (this.keypair && address === this.keypair.address) return this.reply("❌ That is the bot's own wallet.");
    const exists = !!t.state.wallets[address];
    if (!exists && Object.keys(t.state.wallets).length >= MAX_WALLETS) return this.reply(`❌ You are already copying ${MAX_WALLETS} wallets. Remove one first.`);
    let name = args.slice(1).join(' ').trim().slice(0, 30);
    if (!name) name = exists ? t.state.wallets[address].name : this.nextName();
    const clash = t.findWallet(name);
    if (clash && clash !== address) return this.reply(`❌ The name "${esc(name)}" is already used. Pick another one.`);

    const w = await t.addWallet(address, name);
    const s = t.settings();
    await this.reply(
      [
        `✅ ${exists ? 'Updated' : 'Now copying'} <b>${esc(w.name)}</b>`,
        `<a href="${accountLink(address)}">${short(address)}</a>${w.tokenAccounts?.length ? ' (also watching their USDC account, for Fomo trades)' : ''}`,
        ``,
        `When they buy a token, the bot ${t.mode === 'live' ? 'buys' : 'pretends to buy'} ${fmtSol(s.buySol)} SOL of it. When they sell, it sells the same share.`,
        `Mode: ${modeLabel(t.mode)}`,
        exists ? '' : `<i>To rename it: <code>/add ${address} newname</code></i>`,
      ]
        .filter((l) => l !== '')
        .join('\n'),
    );
  }

  nextName() {
    const names = new Set(Object.values(this.trader.state.wallets).map((w) => w.name?.toLowerCase()));
    let i = Object.keys(this.trader.state.wallets).length + 1;
    while (names.has(`wallet${i}`)) i++;
    return `wallet${i}`;
  }

  /** /size NAME 0.2  → that wallet gets its own buy size;  /size NAME 0 → back to normal. */
  async size(args) {
    const t = this.trader;
    const amount = args.at(-1);
    const address = t.findWallet(args.slice(0, -1).join(' '));
    if (!address || args.length < 2) return this.reply(`Usage: <code>/size NAME 0.2</code> gives one wallet its own buy size. <code>/size NAME 0</code> goes back to the normal size (${t.settings().buySol} SOL).`);
    try {
      const v = t.setWalletBuySol(address, amount);
      await this.reply(v != null ? `✅ <b>${esc(t.walletName(address))}</b>: ${v} SOL per copied buy.` : `✅ <b>${esc(t.walletName(address))}</b> uses the normal size again (${t.settings().buySol} SOL).`);
    } catch (e) {
      await this.reply(`❌ ${esc(e.message)}`);
    }
  }

  /**
   * v4.9.6  /chase NAME 50 → that wallet's buys are skipped only when the price is already more than 50% above
   * what it paid;  /chase NAME 0 (or normal) → back to the normal limit. Every other trader keeps the normal one.
   */
  async chase(args = []) {
    const t = this.trader;
    const normal = () => (t.settings().maxChasePct > 0 ? `+${t.settings().maxChasePct}%` : 'off');
    const raw = String(args.at(-1) ?? '').toLowerCase();
    const value = /^(normal|default)$/.test(raw) ? 0 : raw;
    const address = args.length >= 2 ? t.findWallet(args.slice(0, -1).join(' ')) : null;
    if (!address) {
      return this.reply(`Usage: <code>/chase NAME 50</code> gives one wallet its own price limit: I skip its buys only when the price is already more than 50% above what it paid. <code>/chase NAME normal</code> goes back to the normal limit (${normal()}).`);
    }
    const who = esc(t.walletName(address));
    try {
      const v = t.setWalletChasePct(address, value);
      await this.reply(
        v != null
          ? `✅ <b>${who}</b>: price limit +${v}%. I skip its buys only when the price is already more than ${v}% above what it paid. Other traders keep the normal limit (${normal()}).`
          : `✅ <b>${who}</b> uses the normal price limit again (${normal()}).`,
      );
    } catch (e) {
      await this.reply(`❌ ${esc(e.message)}`);
    }
  }

  /**
   * v4.15.0  /pools NAME on → that wallet's coins are copied even when they already trade in a pool; off → never;
   * normal → the nopool setting again.  /mcap NAME 1000 → its own market-cap limit in SOL; 400-1000 → only coins between
   * the two; normal → maxmcap again, no minimum.
   */
  async coinRule(kind, args = []) {
    const t = this.trader;
    const s = t.settings();
    const raw = String(args.at(-1) ?? '').toLowerCase();
    const address = args.length >= 2 ? t.findWallet(args.slice(0, -1).join(' ')) : null;
    const pools = kind === 'pools';
    if (!address || (pools && !/^(on|off|normal)$/.test(raw))) {
      return this.reply(
        pools
          ? `Usage: <code>/pools NAME on</code> copies one wallet's coins even when they already trade in a pool. <code>/pools NAME off</code> skips them, <code>/pools NAME normal</code> follows the normal setting (pool coins ${s.noPool > 0 ? 'skipped' : 'copied'}).`
          : `Usage: <code>/mcap NAME 1000</code> gives one wallet its own market-cap limit in SOL, <code>/mcap NAME 400-1000</code> copies only its coins between the two. <code>/mcap NAME normal</code> goes back to the normal limit (${s.maxMcapSol > 0 ? `${s.maxMcapSol} SOL` : 'off'}).`,
      );
    }
    const who = esc(t.walletName(address));
    try {
      const r = t.setWalletCoinRules(address, pools ? { pools: raw === 'normal' ? null : raw === 'on' } : (([a, b]) => (b === undefined ? { mcap: raw === 'normal' ? 0 : a, mcapMin: 0 } : { mcap: b, mcapMin: a }))(raw.split('-')));
      if (pools) {
        await this.reply(
          r.pools == null
            ? `✅ <b>${who}</b> follows the normal pool-coin setting again.`
            : r.pools
              ? `✅ <b>${who}</b>: pool coins are copied too. The live stop-loss can't watch a pool coin, so its stop-loss works on the regular price check. Other traders keep the normal setting.`
              : `✅ <b>${who}</b>: pool coins are skipped.`,
        );
      } else await this.reply(r.mcap != null ? `✅ <b>${who}</b>: coins ${r.mcapMin != null ? `from ${r.mcapMin} to` : 'under'} ${r.mcap} SOL market cap are copied. Other traders keep the normal limit.` : `✅ <b>${who}</b> uses the normal market-cap limit again.`);
    } catch (e) {
      await this.reply(`❌ ${esc(e.message)}`);
    }
  }

  /**
   * v4.16.0  /takeprofit NAME 60 → sell its coins at +60%.  60 70 → sell 70% there, the rest when it sells.
   * 60 70 30 → and the rest also once it falls 30% from its peak.  normal → the normal take-profit again.
   */
  async takeProfit(args = []) {
    const t = this.trader;
    const normal = () => (t.settings().takeProfitPct > 0 ? `+${t.settings().takeProfitPct}%` : 'off');
    const isNum = (x) => /^\+?\d+(\.\d+)?%?$/.test(String(x));
    let name = [...args];
    const nums = [];
    if (/^normal$/i.test(String(args.at(-1) ?? ''))) name = args.slice(0, -1);
    else while (name.length > 1 && nums.length < 3 && isNum(name.at(-1)) && !t.findWallet(name.join(' '))) nums.unshift(Number(String(name.pop()).replace(/[+%]/g, '')));
    const address = name.length < args.length ? t.findWallet(name.join(' ')) : null;
    if (!address) {
      return this.reply(`Usage: <code>/takeprofit NAME 60</code> sells one wallet's coins at +60%. <code>/takeprofit NAME 60 70 30</code> sells 70% at +60% and keeps the rest until the trader sells or it falls 30% from its peak. <code>/takeprofit NAME normal</code> goes back to the normal take-profit (${normal()}).`);
    }
    const who = esc(t.walletName(address));
    try {
      const r = t.setWalletExit(address, nums.length ? { at: nums[0], share: nums[1], trail: nums[2] } : null);
      await this.reply(r ? `✅ <b>${who}</b>: ${exitText(r)}. The stop-loss still works, and other traders keep the normal take-profit (${normal()}).` : `✅ <b>${who}</b> uses the normal take-profit again (${normal()}).`);
    } catch (e) {
      await this.reply(`❌ ${esc(e.message)}`);
    }
  }

  /**
   * v4.9.5  /firstentry NAME [on|off]: the first-entry rule for one wallet. On: only its first buy of each
   * coin is copied, that coin is never bought again, and after N wins (/set wincap 1 or 2) it is paused
   * until /resume NAME.
   */
  async firstEntry(args = []) {
    const t = this.trader;
    const cap = t.firstEntryCap();
    const last = String(args.at(-1) ?? '').toLowerCase();
    const toggle = last === 'on' || last === 'off' ? last : null;
    const name = (toggle ? args.slice(0, -1) : args).join(' ').trim();
    if (!name) {
      return this.reply(
        `Usage: <code>/firstentry NAME</code> turns the first-entry rule on for one wallet: I copy only its first buy of each coin, never buy that coin again, and stop copying it after ${cap} win${cap === 1 ? '' : 's'} (change with <code>/set wincap 1</code> or <code>2</code>) until you send <code>/resume NAME</code>. <code>/firstentry NAME off</code> turns it off.`,
      );
    }
    const addr = t.findWallet(name);
    if (!addr) return this.reply(`❌ No wallet called "${esc(name)}". See /wallets`);
    const who = esc(t.walletName(addr));
    if (t.setFirstEntry(addr, toggle !== 'off')) {
      return this.reply(
        `🥇 <b>${who}</b>: first-entry rule on. I copy only its first buy of each coin, never buy that coin again, and stop copying it after ${cap} win${cap === 1 ? '' : 's'}. The rug shield's wash and top-up checks don't apply to it; the per-trader limits, the crash exit and the circuit breaker do.`,
      );
    }
    return this.reply(`<b>${who}</b>: first-entry rule off. The rug shield checks its buys like everyone else's.`);
  }

  /** /rename OLDNAME NEWNAME (the old one can also be the address). */
  async rename(args) {
    const t = this.trader;
    let address = null;
    let rest = [];
    for (let i = args.length - 1; i >= 1 && !address; i--) {
      address = t.findWallet(args.slice(0, i).join(' '));
      rest = args.slice(i);
    }
    if (!address || !rest.length) return this.reply('Usage: <code>/rename OLDNAME NEWNAME</code>, for example <code>/rename wallet3 sneaky</code>. The old name can also be the wallet address.');
    const old = t.walletName(address);
    try {
      const name = t.renameWallet(address, rest.join(' '));
      await this.reply(`✏️ <b>${esc(old)}</b> is now called <b>${esc(name)}</b>. Its results and settings stay the same.`);
    } catch (e) {
      await this.reply(`❌ ${esc(e.message)}`);
    }
  }

  async remove(args) {
    const t = this.trader;
    const address = t.findWallet(args.join(' '));
    if (!address) return this.show(this.walletsView());
    const name = t.walletName(address);
    const open = MODES.flatMap((m) => t.positionsList(m).filter((p) => p.source === address));
    t.removeWallet(address);
    let text = `🗑 Stopped copying <b>${esc(name)}</b>.`;
    if (open.length) text += `\n\n${open.length} open position(s) came from this wallet. Their sells won't be copied any more, so sell them yourself from 📊 Positions when you want.`;
    await this.reply(text);
  }

  /**
   * /sell N asks first, naming the exact coin: N is #N on the last positions list the bot showed you
   * (or the current list if it hasn't shown one), never re-counted later. /sell $SYMBOL asks too
   * (symbols are not unique). /sell ADDRESS and /sell all sell at once, by address.
   */
  async sell(args) {
    const t = this.trader;
    let mode = t.mode;
    if (MODES.includes((args[0] ?? '').toLowerCase())) mode = args.shift().toLowerCase();
    if (liveLocked(mode)) return this.refuseLiveSale(t.positionsList(mode).map((p) => p.mint), 'telegram');
    const list = t.positionsList(mode);
    if (!list.length) return this.reply(`No open ${mode} positions to sell.`);
    const arg = (args[0] ?? '').toLowerCase();
    if (arg === 'all') return this.sellCoins(mode, list.map(coinOf), 'you sold it with /sell', { all: true, scope: 'open-now' });
    if (/^\d+$/.test(arg)) {
      const n = Number(arg);
      const shown = this.logData().shown?.[mode];
      const seen = shown?.coins ?? list.map(coinOf);
      const coin = seen[n - 1];
      if (!coin) return this.show(this.positionsView());
      const where = shown ? `#${n} on the list I showed you ${ago(t.now() - shown.at)} ago` : `#${n} on your list right now`;
      const pos = t.book(mode)[coin.mint];
      if (!pos) {
        await this.reply(`${where[0].toUpperCase()}${where.slice(1)} was ${coinName(coin)}, and it's already sold. I didn't sell anything else.`);
        return this.show(this.positionsView());
      }
      if (shown && !samePosition(coin, pos)) {
        // L19: that list showed an earlier position of this coin (or is from before an update).
        await this.reply(`${where[0].toUpperCase()}${where.slice(1)} was ${coinName(coin)}${coin.openedAt != null ? ` opened ${this.openedLabel(coin)}` : ''}. That position is closed${pos ? ` (the coin was bought again at ${this.openedLabel(pos)})` : ''}. Nothing sold.`);
        return this.show(this.positionsView());
      }
      return this.askToSell(mode, coinOf(pos), where);
    }
    if (arg) {
      const byAddress = list.find((p) => p.mint === args[0]);
      // 4e: during an emergency stop even /sell ADDRESS asks first (a new single-use confirmation).
      if (byAddress && this.trader.emergencyStop()) return this.askToSell(mode, coinOf(byAddress), 'the coin you named by its address');
      if (byAddress) return this.sellCoins(mode, [coinOf(byAddress)], 'you sold it with /sell');
      const matches = list.filter((p) => p.symbol?.toLowerCase() === arg.replace(/^\$/, ''));
      if (matches.length === 1) return this.askToSell(mode, coinOf(matches[0]), `the open ${mode} coin called ${esc(args[0])}`);
      if (matches.length > 1) {
        await this.reply(`More than one open coin is called ${esc(args[0])}. Pick the one you mean from the list:`);
        return this.show(this.positionsView());
      }
      await this.reply(`You have no open ${mode} position called ${esc(args[0])}.`);
    }
    return this.show(this.positionsView());
  }

  /** Sends "Sell $X (address)?" with a one-time "Yes" button bound to that coin's address. */
  askToSell(mode, coin, where) {
    const id = this.createConfirm({ mode, coins: [coin], where: 'n' });
    return this.reply(
      `Sell ${coinName(coin)}${coin.openedAt != null ? ` (opened ${this.openedLabel(coin)})` : ''}?\nThat's ${where}.${mode === 'live' ? '\n💰 <b>Live mode: real money.</b>' : ''}${this.trader.emergencyStop() ? `\n${MANUAL_SALE_NOTE}` : ''}`,
      inline([[btn(`✅ Yes, sell ${coin.symbol ? `$${coin.symbol}` : 'it'}`.slice(0, 60), `sc!:${id}`), btn('✖ No', `sc-:${id}`)]]),
    );
  }

  // ------------------------------------------------------------ the backlog after a start (Stage D)

  /** Typed commands that may run again after an interruption (each has a "run twice, same result" test). */
  isRerunnable(cmd) {
    return RERUNNABLE.has(cmd);
  }

  /** What a command changes: commands in the same group decide the same thing. null = nothing shared. */
  groupOf({ type, cmd, args = [] }) {
    const t = this.trader;
    const wallet = (q) => t.findWallet(String(q ?? '').trim()) ?? `name:${String(q ?? '').trim().toLowerCase()}`;
    const setting = (name) => `setting:${SETTINGS[String(name ?? '').toLowerCase()]?.key ?? String(name ?? '').toLowerCase()}`;
    if (type === 'tap') {
      const [k, ...r] = cmd.split(':');
      if (k === 'pause') return 'paused';
      if (k === 'mode' || k === 'live!') return 'mode';
      if (k === 'set') return setting(r[0]);
      if (k === 'add' || k === 'rm!') return `wallet:${r[0]}`;
      if (k === 'wr!') return `wallet-paused:${r[0]}`;
      return null;
    }
    switch (cmd) {
      case 'pause':
        return 'paused';
      case 'resume':
        return args.length ? `wallet-paused:${wallet(args.join(' '))}` : 'paused';
      case 'practice':
        return 'mode';
      case 'live':
        return String(args[0] ?? '').toUpperCase() === 'CONFIRM' ? 'mode' : null;
      case 'set':
        return args[0] ? setting(args[0]) : null;
      case 'size':
        return args.length >= 2 ? `wallet-size:${wallet(args.slice(0, -1).join(' '))}` : null;
      case 'chase':
        return args.length >= 2 ? `wallet-chase:${wallet(args.slice(0, -1).join(' '))}` : null;
      case 'takeprofit': {
        const name = [...args];
        while (name.length > 1 && (/^normal$/i.test(name.at(-1)) || /^\+?\d+(\.\d+)?%?$/.test(name.at(-1))) && !this.trader.findWallet(name.join(' '))) name.pop();
        return name.length ? `wallet-takeprofit:${wallet(name.join(' '))}` : null;
      }
      case 'pools':
      case 'mcap':
        return args.length >= 2 ? `wallet-${cmd}:${wallet(args.slice(0, -1).join(' '))}` : null;
      case 'firstentry': {
        const name = (/^(on|off)$/i.test(String(args.at(-1) ?? '')) ? args.slice(0, -1) : args).join(' ');
        return name ? `wallet-firstentry:${wallet(name)}` : null;
      }
      case 'rename':
        return args[0] ? `wallet-name:${wallet(args[0])}` : null;
      case 'add':
        return args[0] ? `wallet:${args[0]}` : null;
      case 'remove':
        return args.length ? `wallet:${wallet(args.join(' '))}` : null;
      default:
        return null;
    }
  }

  /** A typed command that would sell or go live at once (from the backlog it asks again instead). */
  isMoneyCommand({ cmd, args = [] }) {
    if (cmd === 'live') return String(args[0] ?? '').toUpperCase() === 'CONFIRM';
    if (cmd !== 'sell') return false;
    const a = [...args];
    if (MODES.includes(String(a[0] ?? '').toLowerCase())) a.shift();
    return String(a[0] ?? '').toLowerCase() === 'all' || isAddress(String(a[0] ?? ''));
  }

  /**
   * The plan for everything that piled up while the bot was off (items in Telegram order; one may be
   * an interrupted command). Each item gets { action: 'run' | 'ask' | 'skip', reason, by }.
   * - Taps are never run. AI messages are not run. Typed commands older than 2 minutes are not run.
   * - Money commands (/sell ADDRESS, /sell all, /live CONFIRM) ask again with a fresh confirmation.
   * - Latest choice: in each group only the newest item counts; older ones are replaced by it.
   * - An interrupted settings command runs again only if nothing newer is in its group (and it's
   *   under 2 minutes old, except /pause and /practice). If something newer is in its group but can't
   *   be run or confirmed, an interrupted /pause or /practice is applied anyway (safe default).
   */
  planBacklog(items, { now = this.trader.now(), startedAt = now } = {}) {
    const plan = { items, safeDefaults: [], unverified: [] };
    for (const it of items) {
      it.group = this.groupOf(it);
      it.view = riskOf(it.type, it.cmd, it.args) === 'view';
      it.ai = it.type === 'typed' && it.cmd === 'text' && !it.view;
      it.fresh = it.type === 'typed' && it.at != null && now - it.at <= FRESH_MS;
      // Sent while the bot was off (Telegram's time is in whole seconds; 2 s of slack for the clocks).
      // A message sent after the bot started listening is handled as usual. Known limit: a message
      // to the AI sent while the bot was off, within about 2 s before it started listening, is
      // answered like a message sent while it was running. (Money commands don't use this: below.)
      it.whileOff = it.type === 'tap' || it.at == null || it.at < startedAt - 2000;
      // 4e: an emergency stop sent or tapped while the bot was off is applied whatever its age (it only lowers risk).
      if ((it.type === 'typed' && it.cmd === 'stop') || (it.type === 'tap' && it.cmd === 'estop')) it.decision = { action: 'run', reason: 'stop' };
      else if (it.type === 'tap') it.decision = { action: 'skip', reason: 'tap' };
      else if (it.interrupted) {
        it.decision = !RERUNNABLE.has(it.cmd) ? { action: 'skip', reason: 'interrupted' } : SAFETY[it.cmd] || it.fresh ? { action: 'run', reason: 'rerun' } : { action: 'skip', reason: 'old-interrupted' };
      } else if (it.ai && it.whileOff) it.decision = { action: 'skip', reason: 'ai' };
      else if (!it.fresh) it.decision = { action: 'skip', reason: 'old' };
      // Money commands in a backlog plan always ask again, whatever their time: the first check after
      // a start happens at once, so they were sent while the bot was off (or a moment after it
      // started). No clock comparison decides whether a sale or the live switch runs (Stage F fix).
      else if (this.isMoneyCommand(it)) it.decision = { action: 'ask', reason: 'fresh-confirm' };
      else it.decision = { action: 'run' };
    }
    const groups = new Map();
    for (const it of items) if (it.group) groups.set(it.group, [...(groups.get(it.group) ?? []), it]);
    for (const [group, list] of groups) {
      const latest = list[list.length - 1];
      for (const it of list.slice(0, -1)) {
        const had = it.decision;
        it.decision = { action: 'skip', reason: 'replaced', by: latest, had: had.reason };
      }
      if (latest.decision.action === 'run') continue; // the newest choice is confirmed: it wins
      const safety = list.find((x) => x.interrupted && SAFETY[x.cmd] === group);
      if (safety && safety !== latest) {
        plan.safeDefaults.push(group);
        safety.decision = { action: 'skip', reason: 'safe-default', by: latest };
      } else plan.unverified.push({ group, latest });
    }
    return plan;
  }

  /** Applies the safe state for a group: buying paused, or practice mode. */
  applySafeDefault(group) {
    const t = this.trader;
    if (group === 'paused' && !t.state.paused) t.setPaused(true);
    if (group === 'mode' && t.mode !== 'practice') t.setMode('practice');
  }

  /** A money command from the backlog: asks again with a fresh, one-time confirmation. Never sells or switches by itself. */
  async askFresh(cmd, args = []) {
    const t = this.trader;
    if (cmd === 'live') {
      await this.reply("🔐 You sent <code>/live CONFIRM</code> while I was off, so I didn't switch to live. If you still want it, confirm again here:");
      return this.show(this.liveView());
    }
    const a = [...args];
    let mode = t.mode;
    if (MODES.includes(String(a[0] ?? '').toLowerCase())) mode = a.shift().toLowerCase();
    const list = t.positionsList(mode);
    if (String(a[0] ?? '').toLowerCase() === 'all') {
      if (!list.length) return this.reply(`You sent <code>/sell all</code> while I was off. There are no open ${mode} positions now, so nothing was sold.`);
      const coins = list.map(coinOf);
      const id = this.createConfirm({ mode, coins, all: true, where: 'n' });
      return this.reply(
        `🔐 You sent <code>/sell all</code> while I was off, so I haven't sold anything. Sell these ${coins.length}?\n${coins.map((c) => `• ${coinName(c)}`).join('\n')}\n<i>Only these. A coin bought after this message is not included.</i>`,
        inline([[btn(`✅ Yes, sell these ${coins.length}`, `sc!:${id}`), btn('✖ No', `sc-:${id}`)]]),
      );
    }
    const pos = list.find((p) => p.mint === a[0]);
    if (!pos) return this.reply(`You sent <code>/sell</code> for ${coinName(this.knownCoin(a[0]))} while I was off. It's no longer open, so I didn't sell anything.`);
    await this.reply("🔐 You sent this sale while I was off, so I haven't sold anything yet.");
    return this.askToSell(mode, coinOf(pos), 'the coin you asked to sell while I was off');
  }

  /** The notice after the backlog: what ran, what didn't and why, and the state now. null if nothing to say. */
  describeBacklog(plan) {
    const t = this.trader;
    const hhmm = (ms) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: t.timezone }).format(ms);
    const label = (it) => {
      if (it.type === 'tap') return TAP_LABELS[it.cmd] ?? (it.cmd.startsWith('set:') ? 'a settings button' : 'a button');
      const when = it.at != null ? ` (${hhmm(it.at)})` : '';
      if (it.cmd === 'text') return `${it.ai ? 'a message to the AI' : 'a message'}${when}`; // never the text itself
      return `<code>/${esc(it.cmd)}${it.args?.length ? ` ${esc(it.args.join(' '))}` : ''}</code>${when}`;
    };
    const why = (it) => (it.type === 'tap' ? 'it was a button tapped while I was off' : it.decision.action === 'ask' ? 'it needs a fresh confirmation' : 'it was sent more than 2 minutes before I started');
    const lines = [];
    const of = (reason) => plan.items.filter((it) => it.decision.reason === reason);
    for (const it of of('rerun')) lines.push(`♻️ I restarted while running ${label(it)}, so I ran it again.`);
    for (const it of of('safe-default')) {
      const safe = it.group === 'paused' ? 'buying is ⏸ paused' : 'the bot is in 🧪 practice mode';
      lines.push(`🛡 I restarted while running ${label(it)}. You chose ${label(it.decision.by)} after it, but I can't confirm that (${why(it.decision.by)}), so to be safe ${safe}.`);
    }
    for (const it of of('old-interrupted')) lines.push(`⏭ I restarted while running ${label(it)}. It's more than 2 minutes old, so I didn't run it again.`);
    const replaced = of('replaced');
    if (replaced.length) lines.push(`⏭ Not run, because you chose something newer for the same thing:\n${replaced.map((it) => `• ${label(it)} → ${label(it.decision.by)}`).join('\n')}`);
    const old = of('old');
    if (old.length) lines.push(`⏭ I didn't run these, because you sent them more than 2 minutes before I started: ${old.map(label).join(', ')}.`);
    const ai = of('ai');
    if (ai.length) lines.push(`💬 I didn't answer ${ai.length === 1 ? `your message from ${hhmm(ai[0].at)}` : `your ${ai.length} messages from ${ai.map((it) => hhmm(it.at)).join(', ')}`}: ${ai.length === 1 ? 'it was' : 'they were'} sent while I was off. Send ${ai.length === 1 ? 'it' : 'them'} again if you still want an answer.`);
    const asked = of('fresh-confirm');
    if (asked.length) lines.push(`🔐 You sent ${asked.map(label).join(', ')} while I was off. I didn't do it: I've asked you to confirm again.`);
    const taps = plan.items.filter((it) => it.type === 'tap').length;
    if (taps) lines.push(`⏸ While I was off, you tapped ${taps} button${taps === 1 ? '' : 's'}. To be safe I didn't run ${taps === 1 ? 'it' : 'them'} now. Tap again if you still want ${taps === 1 ? 'it' : 'them'}.`);
    if (!lines.length) return null;
    const touched = new Set(plan.items.map((it) => it.group));
    const rows = [];
    if (touched.has('paused') || touched.has('mode')) {
      lines.push(`Now: buys ${t.state.paused ? '⏸ paused' : '▶️ on'} · ${modeLabel(t.mode)}.`);
      const pausedOpen = plan.unverified.some((u) => u.group === 'paused') || plan.safeDefaults.includes('paused');
      if (pausedOpen) rows.push([t.state.paused ? btn('▶️ Resume buys', 'pause:0') : btn('⏸ Pause buys', 'pause:1')]);
    }
    return { text: lines.join('\n\n'), markup: rows.length ? inline(rows) : null };
  }

  /** A coin that may be closed already: its symbol from the trade history, if known. */
  knownCoin(mint) {
    const h = [...(this.trader.state.history ?? [])].reverse().find((x) => x.mint === mint && x.symbol);
    return { mint, ...(h ? { symbol: h.symbol } : {}) };
  }

  /** state.telegram (shared with the command log in telegram.js). */
  logData() {
    const s = this.trader.state;
    if (!s.telegram || typeof s.telegram !== 'object') s.telegram = { handled: [], open: null };
    return s.telegram;
  }

  /** The numbering of the positions list just shown for `mode`. */
  rememberShown(mode, list) {
    const d = this.logData();
    d.shown = { ...(d.shown && typeof d.shown === 'object' ? d.shown : {}), [mode]: { coins: list.map(coinOf), at: this.trader.now() } };
    this.trader.store.save();
  }

  /** Sell confirmation records: { id: { mode, coins, all?, where, at, usedAt?, cancelledAt? } }. */
  confirms() {
    const d = this.logData();
    if (!d.confirms || typeof d.confirms !== 'object') d.confirms = {};
    return d.confirms;
  }

  /** L19: when a position was opened ("14:05", or "26 Nov 14:05" if not today), in the bot's time zone. */
  openedLabel(p) {
    const t = this.trader;
    const opts = { hour: '2-digit', minute: '2-digit', timeZone: t.timezone };
    const day = (ms) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: t.timezone }).format(ms);
    const time = new Intl.DateTimeFormat('en-GB', opts).format(p.openedAt);
    return day(p.openedAt) === day(t.now()) ? time : `${day(p.openedAt)} ${time}`;
  }

  /** R1.3: a live sale asked for by hand (Telegram): recorded as refused, and answered. Nothing is sold. */
  async refuseLiveSale(mints, source) {
    const t = this.trader;
    for (const mint of mints) await t.blockLiveSale(mint, 1, 'you asked to sell it', { kind: 'manual', source });
    return this.reply(`🔒 ${SALE_REFUSAL}`);
  }

  createConfirm({ mode, coins, all = false, where = 'n', by = 'you' }) {
    const list = this.confirms();
    const now = this.trader.now();
    const keep = Object.entries(list)
      .filter(([, c]) => c && now - c.at < CONFIRM_KEEP_MS)
      .sort((a, b) => a[1].at - b[1].at)
      .slice(-(CONFIRM_KEEP_MAX - 1));
    const id = randomBytes(6).toString('base64url');
    this.logData().confirms = Object.fromEntries([...keep, [id, { mode, coins, ...(all ? { all: true } : {}), where, at: now, ...(by === 'ai' ? { by: 'ai' } : {}) }]]);
    this.trader.store.save();
    return id;
  }

  /**
   * Sells exactly these coins (by address), after saving the addresses to the running command's
   * record. If that save fails, nothing is sold. A coin that is already closed is reported, and no
   * other coin is ever sold in its place.
   */
  /**
   * Sells the given coins' positions. `all` ("Sell all": the question's list, or /sell all) runs as
   * one operation through sell-all.js: one at a time per mode, shared with the dashboard. Every sale is
   * bound to the exact position (openedAt, buyTx) and checked again after any sale of the same coin
   * has finished; a position that closed or was bought again is never sold.
   */
  async sellCoins(mode, coins, reason, { all = false, scope = 'bound' } = {}) {
    const t = this.trader;
    // 4e: during an emergency stop a manual sale is one position, with its own confirmation.
    if (t.emergencyStop() && (all || coins.length !== 1)) {
      await this.reply("🛑 The emergency stop is on: sell positions one at a time (each with its own confirmation). I didn't sell anything.");
      return { refused: true, stopped: true };
    }
    if (liveLocked(mode)) {
      await this.refuseLiveSale(coins.map((c) => c.mint), 'telegram');
      return { refused: true, locked: true };
    }
    // R2/R3: all trading stopped (another program changed state.json, or a review is waiting).
    if (t.store?.tradingStop) {
      await this.reply(`⛔ Nothing was sold: ${esc(t.store.tradingStop)}.`);
      return { refused: true };
    }
    const saveFirst = async () => {
      try {
        if (!this.tg.cmdLog?.annotate({ sale: { mode, coins } })) t.store.saveNow();
        return true;
      } catch (e) {
        this.log.error(`could not save before selling: ${e.message}`);
        await this.reply(`⚠️ I couldn't save to disk, so I didn't sell ${coinNames(coins)}. Nothing was sold.\nCheck that the disk isn't full, then try again.`);
        return false;
      }
    };
    const reopenedText = (xs) => `ℹ️ ${coinNames(xs)}: the position this was for is closed, and the coin was bought again since. I didn't sell the new position${xs.length === 1 ? '' : 's'}.`;
    const closedText = (xs) => `ℹ️ ${coinNames(xs)} ${xs.length === 1 ? 'was' : 'were'} already sold, so I didn't sell ${xs.length === 1 ? 'it' : 'them'} again. Nothing else was sold.`;
    if (all) {
      const strict = coins.map((c) => ({ ...c, buyTx: c.buyTx ?? null })); // like samePosition: no buyTx means none
      const run = await runSellAll({
        t,
        mode,
        scope,
        coins: strict,
        reason,
        source: 'telegram',
        beforeStart: saveFirst,
        onConfirmed: async ({ included, report }) => {
          if (included.length) await this.reply(`⏳ Selling ${included.length === 1 ? coinName(included[0]) : `${included.length} positions`}…`);
          if (report.reopened.length) await this.reply(reopenedText(report.reopened));
        },
      });
      if (run.busy) {
        await this.reply(`⏳ ${esc(busyText(run.active))}`);
        return { refused: true, busy: true };
      }
      if (run.refused || run.op.state === 'not-started') return { refused: true };
      const { report } = run;
      const reopenedLater = report.reopened.filter((x) => x.when !== 'before confirmation');
      if (reopenedLater.length) await this.reply(reopenedText(reopenedLater));
      if (report.alreadyClosed.length) await this.reply(closedText(report.alreadyClosed));
      const extra = [describe(report, { closedReopened: false })];
      if (scope === 'bound' && report.notIncluded.length) {
        const n = report.notIncluded.length;
        extra.push(`Not included (opened after the question): ${report.notIncluded.map(label).join(', ')}. ${n === 1 ? 'It is' : 'They are'} still open.`);
      }
      const text = extra.filter(Boolean).join(' ');
      if (text) await this.reply(`ℹ️ ${esc(text)}`);
      return { op: run.op, report, sold: report.sold, alreadyClosed: report.alreadyClosed, reopened: report.reopened, notSold: [...report.failed, ...report.unknown, ...report.notProcessed] };
    }
    if (!(await saveFirst())) return { refused: true };
    const open = coins.filter((c) => samePosition(c, t.book(mode)[c.mint]));
    const gone = coins.filter((c) => !t.book(mode)[c.mint]);
    const reopened = coins.filter((c) => t.book(mode)[c.mint] && !samePosition(c, t.book(mode)[c.mint])); // L19
    if (open.length) await this.reply(`⏳ Selling ${open.length === 1 ? coinName(open[0]) : `${open.length} positions`}…`);
    const result = { sold: [], alreadyClosed: [...gone], notSold: [], reopened };
    if (reopened.length) await this.reply(reopenedText(reopened));
    const reopenedLater = [];
    for (const c of open) {
      const r = await t.sellPosition(mode, c.mint, 1, reason, { retries: 2, expect: { openedAt: c.openedAt, buyTx: c.buyTx ?? null } });
      if (r?.expectFailed === 'reopened') reopenedLater.push(c); // bought again while this sale waited (L19)
      else if (r?.expectFailed === 'closed') result.alreadyClosed.push(c);
      else if (r) result.sold.push(c);
      else if (!t.book(mode)[c.mint]) result.alreadyClosed.push(c); // something else sold it first
      else result.notSold.push(c);
    }
    if (reopenedLater.length) {
      result.reopened.push(...reopenedLater);
      await this.reply(reopenedText(reopenedLater));
    }
    if (result.alreadyClosed.length) await this.reply(closedText(result.alreadyClosed));
    return result;
  }

  /**
   * After a restart, for a sale that was interrupted: what happened to each coin, from the saved
   * positions and the trade history. Never claims a sale without a recorded sell.
   */
  describeInterrupted(o) {
    const t = this.trader;
    const { mode, coins } = o.sale ?? {};
    if (!MODES.includes(mode) || !Array.isArray(coins) || !coins.length) return null;
    const lines = [];
    const rows = [];
    for (const c of coins) {
      const pos = t.book(mode)[c.mint];
      const sell = [...(t.state.history ?? [])].reverse().find((h) => h.side === 'sell' && h.mode === mode && h.mint === c.mint && h.t >= o.at - 1000);
      if (pos && mode === 'live') {
        lines.push(`• ${coinName(c)}: <b>unknown</b>. It's still listed as open, but in live mode the sale may have gone through on the chain. The wallet check will tell you if it did.`);
      } else if (pos) {
        lines.push(`• ${coinName(c)}: <b>still open</b>. The sale didn't finish.`);
        rows.push([btn(`🔴 Sell ${c.symbol ? `$${c.symbol}` : short(c.mint)}`.slice(0, 40), `s?:${modeKey(mode)}:a:${c.mint}`)]);
      } else if (sell) {
        lines.push(`• ${coinName(c)}: <b>sold</b> (${esc(sell.reason ?? 'sold')}): ${fmtSol(sell.sol)} SOL, ${fmtSigned(sell.pnlSol)}.`);
      } else {
        lines.push(`• ${coinName(c)}: <b>unknown</b>. It's no longer open, but I have no record of selling it.`);
      }
    }
    return {
      text: [`⚠️ I restarted while I was selling ${coinNames(coins)}. I didn't sell anything again automatically.`, ...lines, rows.length ? 'To sell a coin that is still open, tap its button (I will ask first).' : ''].filter(Boolean).join('\n'),
      markup: rows.length ? inline(rows) : null,
    };
  }

  async pause() {
    this.trader.setPaused(true);
    await this.show(this.statusView());
  }

  async resume(args = []) {
    const t = this.trader;
    // "/resume niuniu" turns one paused wallet back on; plain "/resume" restarts all buying.
    if (args[0]) {
      const addr = t.findWallet(args.join(' ').trim());
      if (!addr) return this.reply(`❌ No wallet called "${esc(args.join(' '))}". See /wallets`);
      if (!t.state.wallets[addr].paused) return this.reply(`<b>${esc(t.walletName(addr))}</b> isn't paused: I'm already copying their buys.${t.state.paused ? '\nThe whole bot is paused, though. Send /resume to start buying again.' : ''}`);
      t.resumeWallet(addr);
      const fe = t.state.wallets[addr].firstEntry ? ` First-entry rule: the win count starts again (0 of ${t.firstEntryCap()}).` : '';
      return this.reply(`▶️ Copying <b>${esc(t.walletName(addr))}</b>'s buys again.${fe}`);
    }
    t.setPaused(false);
    if (t.emergencyStop()) await this.reply(STOP_NOT_LIFTED);
    await this.show(this.statusView());
  }

  /** 4e: /stop and the 🛑 button. One tap, no confirmation. */
  async emergencyStopCmd(args = [], source = 'Telegram') {
    const t = this.trader;
    const r = t.startEmergencyStop({ source });
    await this.reply(this.stopNoticeText(r, r.cancelledApprovals ?? 0), inline([[btn('▶️ Resume automatic trading…', 'es?')], [btn('📊 Positions', 'v:pos')]]));
  }

  stopNoticeText(r, cancelled = 0) {
    const t = this.trader;
    const sum = t.resumeSummary();
    const lines = [r.already ? `🛑 <b>The emergency stop is already on</b> (since ${this.clockLabel(r.stop.at)}).` : '🛑 <b>EMERGENCY STOP is on.</b>', esc(STOP_RULES)];
    lines.push(`Positions held: ${sum.held}.`);
    if (sum.due.length) lines.push(`⚠️ Already past an automatic exit (by the last known price): ${sum.due.map((d) => `${esc(d.symbol ? `$${d.symbol}` : short(d.mint))} (${d.kind}, ${pct(d.change)})`).join(', ')}. Nothing is sold while the stop is on.`);
    if (cancelled) lines.push(`${cancelled} AI approval${cancelled === 1 ? '' : 's'} waiting for your tap ${cancelled === 1 ? 'was' : 'were'} cancelled.`);
    if (r.saved === false) lines.push(`⚠️ I couldn't save the stop to disk (${esc(r.error ?? 'error')}). It holds now, and I keep trying to save it.`);
    lines.push('It stays on after a restart. Only you can lift it: tap ▶️ Resume automatic trading… and then confirm.');
    return lines.join('\n');
  }

  resumeOfferText(offer) {
    const lines = ['▶️ <b>Resume all automatic trading?</b>', `Positions held: ${offer.held}. Wallets copied: ${offer.wallets}. Copy buys start again.`];
    if (offer.due.length) lines.push(`⚠️ <b>These would be sold right away</b> by an automatic exit (by the last known price): ${offer.due.map((d) => `${esc(d.symbol ? `$${d.symbol}` : short(d.mint))} (${d.kind}, ${pct(d.change)})`).join(', ')}.`);
    else lines.push('No position is past an automatic exit by the last known price.');
    lines.push('<i>This button works once, for 10 minutes.</i>');
    return lines.join('\n');
  }

  clockLabel(ms) {
    const t = this.trader;
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: t.timezone }).format(ms);
  }

  /** 4e: why a "Yes, sell" confirmation can't be used during the stop, or null (no stop, or it may). */
  stopRefusesConfirm(c) {
    const stop = this.trader.emergencyStop();
    if (!stop) return null;
    if (c.by === 'ai') return 'The emergency stop is on, and this sell button was prepared by the AI.';
    if (!(c.at >= stop.at)) return 'This sell button is from before the emergency stop. Open 📊 Positions and confirm the sale again.';
    if (c.all || c.coins.length !== 1) return 'The emergency stop is on: sell positions one at a time.';
    if (!(this.trader.now() - c.at <= MANUAL_CONFIRM_MS)) return 'This sell button expired (10 minutes during the emergency stop). Confirm the sale again.';
    return null;
  }

  /** /check ADDRESS: the wallet report card (grade A–F with the reasons). */
  async check(args = []) {
    const address = String(args[0] ?? '').trim();
    if (!isAddress(address)) return this.reply('Send <code>/check ADDRESS</code> with the wallet address, and I will grade the trader.');
    const box = this.getBot()?.toolbox;
    if (!box) return this.reply('Starting up, try again in a few seconds.');
    await this.reply('🔍 Checking their recent trades… (about 20–40 seconds)');
    const r = await box.run('check_wallet', { address });
    await this.reply(reportCardText(address, r), r.already_copied ? null : inline([[btn('✅ Copy this wallet', `add:${address}`), btn('✖ No', 'x')]]));
  }

  async set(args) {
    const t = this.trader;
    const name = (args[0] ?? '').toLowerCase();
    if (name === 'reset') {
      t.state.overrides = {};
      t.store.save();
      return this.reply('✅ Settings reset to the values in .env');
    }
    if (!SETTINGS[name]) return this.show(this.settingsView());
    const r = parseSetting(name, args[1]);
    if (r.error) return this.reply(`❌ ${esc(r.error)}. Example: <code>/set ${name} ${t.settings()[SETTINGS[name].key]}</code>`);
    t.state.overrides[r.key] = r.value;
    t.store.save();
    await this.reply(`✅ ${esc(r.def.label)}: <b>${r.value}</b>`);
  }

  async wallet() {
    if (!this.keypair) return this.reply('No bot wallet loaded.');
    let bal = null;
    try {
      bal = (await this.trader.liveCheck()).balanceSol;
    } catch {}
    await this.reply(
      [
        `<b>Bot wallet</b> (the bot trades from this one)`,
        `<code>${this.keypair.address}</code>`,
        `Balance: ${bal != null ? `${fmtSol(bal)} SOL` : '?'}`,
        `<a href="${accountLink(this.keypair.address)}">See it on Solscan</a>`,
        ``,
        `To fund it, send SOL to the address above from Phantom or an exchange.`,
        `To see it in Phantom, open the Alex Bot dashboard on your PC → Money → "Open in Phantom".`,
        `🔒 Never send that key to anyone, and never paste it into Telegram.`,
      ].join('\n'),
    );
  }

  async live(args) {
    const t = this.trader;
    if (t.mode === 'live') return this.show(this.statusView());
    if ((args[0] ?? '').toUpperCase() === 'CONFIRM') return this.reply(`🔒 ${SWITCH_REFUSAL}`); // R1.3 live lock
    await this.show(this.liveView());
  }

  async practice() {
    const t = this.trader;
    if (t.mode === 'practice') return this.reply('Already in practice mode.');
    t.setMode('practice');
    const liveOpen = t.positionsList('live').length;
    await this.reply(
      `🧪 Practice mode is ON. New buys are simulated.${liveOpen ? `\nYou have ${liveOpen} live position(s). They are watched. ${SALE_REFUSAL.split('.')[0]}.` : ''}`,
    );
  }

  async text(args) {
    const raw = (args[0] ?? '').trim();
    const lower = raw.toLowerCase();
    const fromKeyboard = KEYBOARD_COMMANDS.find(([word]) => lower.includes(word));
    if (fromKeyboard && raw.length < 20) return this.handle(fromKeyboard[1], []);
    const ai = this.getAi();
    if (ai) return this.askAi(ai, raw);
    if (isAddress(raw)) {
      if (this.trader.state.wallets[raw]) return this.reply(`You already copy this wallet (<b>${esc(this.trader.walletName(raw))}</b>).`);
      return this.reply(`Copy this wallet?\n<code>${esc(raw)}</code>`, inline([[btn('✅ Yes, copy it', `add:${raw}`), btn('🔍 Check it first', `chk:${raw}`)], [btn('✖ No', 'x')]]));
    }
    await this.reply(`Tap the buttons below 👇, or paste a wallet address to copy it.\n\n💬 <i>Want to talk to me in normal words, like Grok? Open the Alex Bot app on your PC and add an AI key in the chat box.</i>`, MAIN_KEYBOARD);
  }

  /** Free text goes to the chat brain; sells it prepares come back as buttons. */
  async askAi(ai, text) {
    this.tg.api('sendChatAction', { chat_id: this.tg.ownerId, action: 'typing' }).catch(() => {});
    let r;
    try {
      r = await ai.chat('telegram', text);
    } catch (e) {
      return this.reply(`🤖 I couldn't think right now: ${esc(e.message)}\nThe buttons below still work.`);
    }
    // Each button is bound to the exact coins at this moment and works once (see 'sc!').
    const notes = [];
    const rows = [];
    for (const a of r.actions) {
      if (a.kind === 'approve') {
        // Step 1: a change the AI asked for. Nothing has changed yet; your tap runs exactly this, once. The
        // button carries a number only, so it can never show a cut-off value; the full change is written out.
        const n = r.actions.filter((x) => x.kind === 'approve').indexOf(a) + 1;
        rows.push([btn(`✅ Approve #${n}`, `ap!:${a.id}`), btn(`✖ No #${n}`, `ap-:${a.id}`)]);
        notes.push(`<i>#${n} waiting for your approval (expires in 10 minutes): ${esc(a.label)}. Nothing has changed yet.</i>`);
        continue;
      }
      const coins = a.kind === 'sell_all' ? this.trader.positionsList(a.mode).map(coinOf) : [coinOf(this.trader.book(a.mode)[a.mint] ?? { mint: a.mint })];
      if (!coins.length) continue;
      const id = this.createConfirm({ mode: a.mode, coins, all: a.kind === 'sell_all', where: 'n', by: 'ai' });
      rows.push([btn(`✅ ${a.label}`.slice(0, 60), `sc!:${id}`)]);
      notes.push(`<i>"${esc(a.label)}" sells exactly: ${coinNames(coins)}.</i>`);
    }
    // Sell buttons share one "No"; each approval already has its own.
    if (r.actions.some((a) => a.kind !== 'approve') && rows.length) rows.push([btn('✖ No', 'x')]);
    await this.reply([esc(r.text), ...notes].join('\n'), rows.length ? inline(rows) : undefined);
  }
}
