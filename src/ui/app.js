// Alex Bot app screen: you talk to your bot like a teammate.
// Sidebar = the bot and the wallets it copies; middle = the conversation (with live trade cards);
// right = the bot's "desk" (positions, wallets, settings, money).

import { newRequestId, saveEntry, loadEntry, clearEntry, decide, TEXT as SELL_TEXT, MODES as SELL_MODES } from './sell-status.js';
import { CHAT_MAX, addToChat, loadChat, chatShown, capSkipLines } from './chat-log.js';
import { moneyLine, moneyAction } from './money.js';
import { createDrafts } from './drafts.js';
import { rankCopied, winRateText, FEW_TRADES } from './leaderboard.js';
import { LEADER_COLUMNS, leaderRow, WEEK_COLUMNS, weekRow, portfolioTable, sol as tiSol } from './ti-view.js';
import { RANGES, chartModel, pointAt, zoomFromDrag, timeLabel, xOf, yOf } from './profit-chart.js';

const $ = (sel) => document.querySelector(sel);

/** Builds elements safely: text is never parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') el.style.cssText = v; // via CSSOM, which the page's security policy allows
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const fill = (el, ...children) => el.replaceChildren(...children.flat(Infinity).filter((c) => c != null && c !== false));
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const btn = (text, cls, onclick, attrs = {}) => h('button', { type: 'button', class: `b ${cls ?? ''}`, onclick, ...attrs }, text);
// R1.3: the safety lock (the server refuses every live sale; these are display only).
const SAFETY_SALE = 'The bot will not sell live positions while the safety lock is active. No sale was attempted.';
const para = (...c) => h('p', {}, ...c);
const code = (t) => h('code', {}, t);
const ol = (items) => h('ol', {}, items.map((i) => h('li', {}, i)));

// R1.3 (30 Nov): every "Sell all" the page sends (its own button, the panic button, an AI-prepared
// button) gets a request ID that is remembered in the browser before it is sent, so after a dropped
// connection or a refresh the page can ask the bot what became of it (sell-status.js).
const sellStore = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

async function api(path, body) {
  const sellAll = path === '/api/sell' && body?.mint === 'all' && SELL_MODES.includes(body.mode);
  if (sellAll) {
    body = { ...body, requestId: newRequestId() };
    saveEntry(sellStore(), body.mode, { requestId: body.requestId, mode: body.mode, sentAt: Date.now(), botStartedAt: S?.dash?.startedAt ?? null });
  }
  let res;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Alex-Bot': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    if (sellAll) {
      followSellAll(body.mode);
      throw new Error(SELL_TEXT.lost);
    }
    throw new Error("Couldn't reach Alex Bot's engine (the connection dropped). Is the black Alex Bot window still open? Try again.");
  }
  const disposition = res.headers.get('Content-Disposition') ?? '';
  if (res.ok && disposition.startsWith('attachment')) return { file: await res.blob(), name: /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'download' }; // a file (the Excel export)
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (sellAll) {
      // Another "Sell all" is running: follow that one instead.
      const other = data.inProgress;
      if (other?.requestId) {
        saveEntry(sellStore(), body.mode, { requestId: other.requestId, mode: body.mode, sentAt: Date.now(), botStartedAt: S?.dash?.startedAt ?? null });
        followSellAll(body.mode);
      } else clearEntry(sellStore(), body.mode);
    }
    throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status, data });
  }
  if (sellAll) clearEntry(sellStore(), body.mode);
  return data;
}

/** Asks the bot about a remembered "Sell all" until there is an answer to show (see sell-status.js). */
const sellFollow = {};
async function followSellAll(mode) {
  if (sellFollow[mode]) return;
  sellFollow[mode] = true;
  let shown = null;
  try {
    for (;;) {
      const entry = loadEntry(sellStore(), mode);
      if (!entry) return;
      let answer = null;
      try {
        const res = await fetch('/api/sell-all/status', { method: 'POST', headers: { 'X-Alex-Bot': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: entry.requestId, mode }) });
        if (res.ok) answer = await res.json();
      } catch {
        answer = null;
      }
      const d = decide(entry, answer);
      if (d.kind !== shown || d.kind === 'running') toast(d.kind === 'done' ? `${d.message} Details in Telegram.` : d.message, d.kind === 'done' || d.kind === 'running' ? 'ok' : 'err');
      shown = d.kind;
      if (!d.keep) {
        clearEntry(sellStore(), mode);
        refresh();
        return;
      }
      await new Promise((r) => setTimeout(r, d.kind === 'unreachable' ? 5000 : 3000));
    }
  } finally {
    sellFollow[mode] = false;
  }
}

const fmt = {
  sol(n) {
    if (n == null || !Number.isFinite(n)) return '–';
    const a = Math.abs(n);
    return a >= 100 ? n.toFixed(1) : a >= 1 ? n.toFixed(3) : n.toFixed(4);
  },
  signed: (n) => (n == null || !Number.isFinite(n) ? '–' : `${n >= 0 ? '+' : ''}${fmt.sol(n)}`),
  pct: (x) => (x == null || !Number.isFinite(x) ? '–' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`),
  ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return 'now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m`;
    const hr = Math.floor(m / 60);
    return hr < 48 ? `${hr}h` : `${Math.floor(hr / 24)}d`;
  },
  short: (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '?'),
  cls: (n) => (n > 0 ? 'pos' : n < 0 ? 'neg' : ''),
};
const tokenLabel = (x) => (x.symbol ? `$${x.symbol}` : fmt.short(x.mint));
const isAddress = (t) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t);

function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), kind === 'err' ? 6000 : 3000);
}

async function act(button, fn, okMsg) {
  if (button) button.disabled = true;
  try {
    const r = await fn();
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
    await refresh();
    return r ?? true;
  } catch (e) {
    toast(e.message, 'err');
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

function modal({ title, body = [], confirmText = 'OK', cancelText = 'Cancel', danger = false, requireCheck = null }) {
  return new Promise((resolve) => {
    const box = $('#modal-box');
    const check = requireCheck ? h('input', { type: 'checkbox' }) : null;
    const ok = btn(confirmText, danger ? 'danger' : 'primary', () => close(true));
    if (requireCheck) ok.disabled = true;
    const close = (v) => {
      $('#modal').hidden = true;
      fill(box);
      resolve(v);
    };
    if (check) check.addEventListener('change', () => (ok.disabled = !check.checked));
    fill(box, h('h3', { text: title }), body, check ? h('label', { class: 'toggle' }, check, requireCheck) : null, h('div', { class: 'modal-actions' }, cancelText ? btn(cancelText, 'ghost', () => close(false)) : null, ok));
    $('#modal').hidden = false;
  });
}

// ===================================================================== the Alex Bot character

let avaCount = 0;
function avatar() {
  const id = `ag${++avaCount}`;
  const wrap = document.createElement('span');
  // Static markup only (no user text), so innerHTML is safe here.
  wrap.innerHTML = `<svg class="ava" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffd866"/><stop offset="1" stop-color="#c98a00"/></linearGradient></defs><line x1="32" y1="5" x2="32" y2="11" stroke="#ffe08a" stroke-width="2.5"/><circle class="antenna" cx="32" cy="5" r="3.5" fill="#f5b400"/><rect x="6" y="10" width="52" height="48" rx="21" fill="url(#${id})"/><g class="eyes"><ellipse cx="24" cy="31" rx="6.5" ry="8" fill="#fff"/><ellipse cx="40" cy="31" rx="6.5" ry="8" fill="#fff"/><g class="pupils"><circle cx="25" cy="32" r="3.4" fill="#141414"/><circle cx="41" cy="32" r="3.4" fill="#141414"/></g></g><path class="mouth" d="M27 45 q5 4 10 0" stroke="#141414" stroke-width="2.6" fill="none" stroke-linecap="round"/></svg>`;
  return wrap.firstElementChild;
}
/** Avatars in the conversation stay calm; the big one and the header one show what the bot is doing. */
function avaWrap(cls = 'small', state = 'idle') {
  const w = h('span', { class: `ava-wrap ${cls}` });
  w.append(avatar());
  w.dataset.state = state;
  return w;
}
function setAva(wrap) {
  if (!wrap.firstChild) wrap.append(avatar());
  const s = botState();
  if (wrap.dataset.state !== s) wrap.dataset.state = s;
}

// ===================================================================== state

const store = {
  get(k, d) {
    try {
      const v = JSON.parse(localStorage.getItem(k));
      return v ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  },
};

let S = null;
let quitting = false;
let busy = false;
// L21: the page keeps only the newest CHAT_MAX entries (see chat-log.js). chatSeq counts every entry
// ever added: the redraw check uses it, because a full list's length no longer changes.
let chat = loadChat(store.get('alexbot.chat.v2', []));
capSkipLines(chat); // only the newest 50 skipped-buy lines are shown (display only)
let chatSeq = 0;
let lastSeen = store.get('alexbot.lastSeen.v2', 0);
let lastSkipSeen = store.get('alexbot.lastSkip.v1', 0);
let lastNoticeSeen = store.get('alexbot.lastNotice.v1', 0); // v4.9.5: the bot's notices (the win cap) shown in the chat
let addMode = false;
let aiProvider = 'claude';
let showAiCard = !store.get('alexbot.aiLater', false);
let panelView = null;
let setupErr = null;
let setupBusy = false;
let lastTradeAt = 0;
let firstDash = true;
let settingsDirty = false;
const drafts = createDrafts(); // typing in the wallet and settings forms survives a redraw
let posTab = null;
let lastSig = '';

function botState() {
  if (!S) return 'idle';
  if (!S.setupDone) return 'waiting';
  if (busy || setupBusy) return 'working';
  if (S.paused) return 'sleeping';
  if (Date.now() - lastTradeAt < 8000) return 'done';
  return 'idle';
}

function save() {
  store.set('alexbot.chat.v2', chat.slice(-CHAT_MAX));
  store.set('alexbot.lastSeen.v2', lastSeen);
  store.set('alexbot.lastSkip.v1', lastSkipSeen);
  store.set('alexbot.lastNotice.v1', lastNoticeSeen);
}
function push(item) {
  chatSeq += addToChat(chat, { t: Date.now(), ...item });
  save();
  renderTranscript(true);
}

// ===================================================================== transcript pieces

const userMsg = (text) => h('div', { class: 'm user' }, h('div', { class: 'bubble' }, text));
function botMsg(content, err = false) {
  return h('div', { class: `m bot${err ? ' err' : ''}` }, avaWrap(), h('div', { class: 'body' }, content));
}
const botWorking = (text) => h('div', { class: 'm bot' }, avaWrap('small', 'working'), h('div', { class: 'working' }, h('span', { class: 'spinner' }), text));
const eventLine = (text) => h('div', { class: 'ev' }, text);
const card = (...c) => h('div', { class: 'card' }, c);

function hello(title, text) {
  const w = avaWrap('big', botState());
  return h('div', { class: 'hello' }, w, h('h1', {}, title), h('p', {}, text));
}

const STEP_LABEL = {
  get_overview: 'Checked my status',
  list_positions: 'Looked at your positions',
  list_wallets: 'Looked at the wallets I copy',
  get_results: 'Read your results',
  get_today: "Looked at today's numbers",
  get_team: 'Checked the team',
  add_wallet: 'Added the wallet',
  remove_wallet: 'Removed the wallet',
  set_wallet_size: "Changed that wallet's buy size",
  set_wallet_chase: "Changed that wallet's price limit",
  set_paused: 'Changed pause',
  change_setting: 'Changed a setting',
  prepare_sell: 'Prepared the sell',
  check_wallet: "Read the wallet's recent trades",
  token_info: 'Looked up the token',
};

function actionButton(a) {
  if (a.kind === 'approve' && S.emergencyStop) return btn(`🛑 ${a.label}`, 'ghost sm', null, { disabled: true, title: 'The emergency stop cancelled this AI approval.' });
  if (a.kind === 'approve') {
    // Step 1: a change the AI asked for. Nothing has changed until you tap Approve (once, within 10 minutes).
    const answer = (approve) => async (e) => {
      const box = e.target.closest('.btns');
      const r = await act(e.target, () => api('/api/ai/approve', { id: a.id, approve }));
      if (r) {
        box?.querySelectorAll('button').forEach((b) => (b.disabled = true));
        push({ type: 'event', text: r.message });
      }
    };
    return h('span', { class: 'approve-pair' }, btn(`✅ Approve: ${a.label}`, 'primary sm', answer(true)), btn('✖ No', 'ghost sm', answer(false)));
  }
  if (a.kind === 'add') {
    if (S.emergencyStop) return btn(`🛑 ${a.label}`, 'ghost sm', null, { disabled: true, title: 'The emergency stop is on: AI actions are blocked.' });
    return btn(`✅ ${a.label}`, 'primary sm', async (e) => {
      const r = await act(e.target, () => api('/api/wallets/add', { address: a.address, name: a.name ?? '' }));
      if (r) push({ type: 'event', text: `Started copying ${a.name || fmt.short(a.address)}` });
    });
  }
  // L19 (R1.3): an AI "Sell all" stays bound to the positions this answer showed (newer ones are not
  // included, and the result says so); a single AI sale is bound to its position.
  const sell = a.kind === 'sell_all' ? { mode: a.mode, mint: 'all', ...(Array.isArray(a.positions) ? { positions: a.positions } : {}) } : { mode: a.mode, mint: a.mint, openedAt: a.openedAt, buyTx: a.buyTx };
  if (a.mode === 'live') return btn(`🔒 ${a.label}`, 'ghost sm', null, { disabled: true, title: SAFETY_SALE });
  if (S.emergencyStop) return btn(`🛑 ${a.label}`, 'ghost sm', null, { disabled: true, title: 'The emergency stop is on: AI sale buttons are blocked. Sell by hand from Positions.' });
  return btn(`✅ ${a.label}`, 'danger sm', (e) => act(e.target, () => api('/api/sell', sell), (r) => `${r?.message ?? 'Sold.'} Details in Telegram.`));
}

function walletName(address) {
  return S?.wallets?.find((w) => w.address === address)?.name ?? null;
}

function tradeCard(tr) {
  const isBuy = tr.side === 'buy';
  const open = isBuy && S?.positions?.[tr.mode]?.some((p) => p.mint === tr.mint);
  const from = tr.source ? walletName(tr.source) : null;
  const speed = isBuy && tr.lagSec != null ? `${tr.lagSec}s after them${tr.gapPct != null ? `, price ${tr.gapPct >= 0 ? '+' : ''}${tr.gapPct}%` : ''}` : null;
  const sub = [`${fmt.sol(tr.sol)} SOL`, !isBuy && tr.pnlSol != null ? `${fmt.signed(tr.pnlSol)} SOL profit` : null, from ? `from ${from}` : null, speed, tr.mode === 'live' ? 'LIVE' : 'practice', fmt.ago(Date.now() - tr.t)].filter(Boolean).join(' · ');
  return h(
    'div',
    { class: 'card trade' },
    h('div', { class: 'ic' }, isBuy ? '🟢' : tr.pnlSol >= 0 ? '🔵' : '🔴'),
    h('div', { class: 'grow' }, h('div', { class: 'title' }, isBuy ? `Copied buy · ${tokenLabel(tr)}` : `Sold · ${tokenLabel(tr)}`), h('div', { class: 'sub' }, sub), !isBuy && tr.reason ? h('div', { class: 'sub' }, tr.reason) : null),
    h('div', { class: 'row-btns' }, link(`https://dexscreener.com/solana/${tr.mint}`, 'Chart'), open ? btn('Sell', 'danger sm', (e) => sellOne(e.target, { mode: tr.mode, mint: tr.mint, symbol: tr.symbol })) : null),
  );
}

function renderItem(it) {
  if (it.type === 'user') return userMsg(it.text);
  if (it.type === 'event') return eventLine(it.text);
  if (it.type === 'trade') return tradeCard(it.trade);
  const trace = it.steps?.length ? h('div', { class: 'trace' }, it.steps.map((s) => h('span', { class: s.ok ? '' : 'bad' }, STEP_LABEL[s.tool] ?? s.tool))) : null;
  const actions = it.actions?.length ? h('div', { class: 'card approve' }, h('div', { class: 'title' }, 'Waiting for you'), h('div', { class: 'btns' }, it.actions.map(actionButton))) : null;
  return botMsg([trace, it.text, actions], it.err);
}

function aiSetupCard() {
  const p = S.ai.providers[aiProvider];
  const key = h('input', { class: 'field', type: 'text', placeholder: `API key (${p.keyHint})`, autocomplete: 'off', spellcheck: 'false', 'data-keep': '1' });
  const choose = (id, title, text) => h('button', { type: 'button', class: aiProvider === id ? 'on' : '', onclick: () => ((aiProvider = id), renderTranscript(false, true)) }, h('b', {}, title), h('span', {}, text));
  const turnOn = btn('Turn on', 'primary', async (e) => {
    const r = await act(e.target, () => api('/api/ai/setup', { provider: aiProvider, key: key.value.trim() }), (x) => `My brain is on (${x.label})`);
    if (r) {
      showAiCard = false;
      push({ type: 'bot', text: "🧠 I'm awake! Ask me anything, like \"how am I doing?\" or \"is this wallet any good?\". It works in Telegram too." });
    }
  });
  return botMsg([
    para("Give me a brain 🧠 and you can talk to me in normal words, in Georgian or English: \"how am I doing?\", \"copy this wallet\", \"is this wallet good?\", \"pause buying\"."),
    h(
      'div',
      { class: 'card' },
      h('div', { class: 'choice' }, choose('claude', 'Claude', 'Recommended · cheapest'), choose('grok', 'Grok', 'xAI · about 20× more per message')),
      h('div', { class: 'sub' }, '1. Go to ', link(p.keyUrl, p.keyUrl.replace('https://', '')), ', sign up, add a little credit (for example $5) and create an API key.  2. Paste it here:'),
      h('div', { class: 'btns' }, key, turnOn, btn('Later', 'ghost sm', () => ((showAiCard = false), store.set('alexbot.aiLater', true), renderTranscript(false, true)))),
      h('div', { class: 'sub', style: 'margin-top:8px' }, "You pay the AI company directly. With Claude it's usually less than 1 cent per message."),
    ),
  ]);
}

// ===================================================================== first-run setup, as a conversation

function setupStep() {
  const st = S.setup;
  if (!st.telegram.ok) return { key: 'token', n: 1 };
  if (!st.owner.ok) return { key: 'owner', n: 2 };
  if (!st.helius.ok) return { key: 'helius', n: 3 };
  if (!(st.jupiter.ok || st.jupiter.skipped)) return { key: 'jupiter', n: 4 };
  return { key: 'finish', n: 4 };
}

function setupNodes() {
  // R1.3/R3: a safe stop (with recovery, when it applies); R2: another copy holds this folder/wallet.
  if (S.safeStop) return [botMsg(S.safeStop.text, true), S.recovery ? recoveryMsg() : null].filter(Boolean);
  if (S.lockRefused) return [botMsg(S.error ?? 'Another Alex Bot is running with this data folder or wallet.', true)];
  const st = S.setup;
  const u = st.telegram.username;
  const out = [hello("Hey, I'm Alex Bot 👋", "I copy the trades of wallets you pick, and you can talk to me like a teammate. Let's set me up: 4 quick steps, about 5 minutes, all free.")];
  const tail = () => {
    if (setupErr) out.push(botMsg(setupErr, true));
    if (setupBusy) out.push(botWorking('Checking…'));
    return out;
  };

  out.push(botMsg([para('Step 1 of 4 · Telegram. This becomes your phone app.'), ol([['Open ', link('https://t.me/BotFather', '@BotFather'), ' in Telegram (it has a blue tick).'], ['Send ', code('/newbot'), ', type a name, then a username that ends in ', code('bot'), '.'], ['Copy the token it sends you and paste it below 👇']])]));
  if (!st.telegram.ok) return tail();
  out.push(userMsg('🔒 Telegram bot token'), botMsg(`✓ Connected to @${u}`));

  out.push(botMsg([para('Step 2 of 4 · Open ', link(`https://t.me/${u}`, `@${u}`), ' in Telegram and send it ', h('b', {}, 'hi'), ". That's how I know who my boss is, so only you can control me.")]));
  if (!st.owner.ok) {
    const c = st.candidate;
    out.push(c ? botMsg(card(h('div', { class: 'found' }, h('div', { class: 'grow' }, 'Message from ', h('b', {}, c.username ? `${c.name} (@${c.username})` : c.name)), btn("That's me", 'primary', (e) => setupAct(e.target, '/api/setup/owner', { id: c.id }))))) : botWorking('Waiting for your "hi" in Telegram…'));
    return tail();
  }
  out.push(userMsg("That's me"), botMsg(`✓ Nice to meet you, ${st.owner.name}. Only you can control me.`));

  out.push(botMsg([para('Step 3 of 4 · I need a Helius key to see Solana trades the moment they happen. The free plan is enough.'), ol([['Go to ', link('https://dashboard.helius.dev', 'dashboard.helius.dev'), ' and sign up.'], ['Open ', h('b', {}, 'API Keys'), ', copy your key and paste it below 👇']])]));
  if (!st.helius.ok) return tail();
  out.push(userMsg('🔒 Helius key'), botMsg('✓ Helius works. I can see the blockchain now.'));

  out.push(botMsg([para('Step 4 of 4 · Last one: a Jupiter key, so I can buy and sell at the best price.'), ol([['Go to ', link('https://developers.jup.ag/portal', 'developers.jup.ag/portal'), ', sign in and create an API key.'], ['Paste it below 👇']]), h('div', { class: 'btns' }, btn('Skip for now', 'ghost sm', (e) => setupAct(e.target, '/api/setup/jupiter', { skip: true })))]));
  if (!(st.jupiter.ok || st.jupiter.skipped)) return tail();
  out.push(userMsg(st.jupiter.ok ? '🔒 Jupiter key' : 'Skip for now'), botMsg(st.jupiter.ok ? `✓ Jupiter works${st.jupiter.solPrice ? ` (1 SOL ≈ $${st.jupiter.solPrice.toFixed(2)})` : ''}.` : "OK, I'll use Jupiter without a key for now (slower limits)."));

  out.push(botMsg([para('All set! 🎉 I start in practice mode: real prices, no real money. You can switch to real money later.'), h('div', { class: 'btns' }, btn('🚀 Start Alex Bot', 'primary', finishSetup))]));
  if (S.starting) out.push(botWorking('Starting…'));
  if (S.error) out.push(botMsg(S.error, true));
  return tail();
}

// R3: recovery after a safe stop. The candidates are read only; restoring one asks first, writes
// its exact bytes to state.json, and starts the bot with all trading stopped until you review.
let recoveryList = null;
let recoveryLoading = false;
function loadRecovery() {
  if (recoveryLoading) return;
  recoveryLoading = true;
  api('/api/recovery')
    .then((r) => (recoveryList = r))
    .catch((e) => (recoveryList = { error: e.message }))
    .finally(() => {
      recoveryLoading = false;
      renderTranscript(false, true);
    });
}
function recoveryMsg() {
  if (!recoveryList) {
    loadRecovery();
    return botWorking('Looking for backups…');
  }
  if (recoveryList.error) return botMsg(`Couldn't list the backups: ${recoveryList.error}`, true);
  const when = (t) => (t ? new Date(t).toLocaleString() : '?');
  const rows = recoveryList.candidates.map((c) =>
    h(
      'li',
      {},
      h('b', {}, c.file),
      ` · saved ${when(c.modified)} · `,
      c.usable ? `${c.practice} practice, ${c.live} live position${c.live === 1 ? '' : 's'}, ${c.wallets} wallet${c.wallets === 1 ? '' : 's'}${c.lastTrade ? `, last trade ${when(c.lastTrade)}` : ''}` : `can't be used: ${c.problem}`,
      c.usable && !recoveryList.readOnly ? h('div', { class: 'btns' }, btn('Restore this one', 'ghost sm', (e) => restoreCandidateUi(e.target, c))) : null,
    ),
  );
  return botMsg([
    para(
      '♻️ Recovery. ',
      recoveryList.preserved
        ? `The damaged state.json was copied to data/${recoveryList.preserved} (checked byte for byte).`
        : recoveryList.readOnly
          ? 'state.json is damaged and could not be copied first, so it was left exactly as it is.'
          : 'state.json is missing.',
    ),
    recoveryList.readOnly ? para(`Recovery is read only here: ${recoveryList.reason}. Restore a backup by hand (copy it to data/state.json).`) : para('Choose the file to restore. After restoring, all trading stays stopped until you review the positions.'),
    rows.length ? h('ol', {}, rows) : para('No backups were found.'),
  ]);
}
async function restoreCandidateUi(button, c) {
  const ok = await modal({
    title: `Restore ${c.file}?`,
    body: [para(`Its exact contents become data/state.json. Nothing is deleted. After restoring, Alex Bot starts with all trading stopped (no buys, no automatic exits, no sales) until you review the positions.`)],
    confirmText: 'Restore',
    requireCheck: 'I understand positions are not managed until I finish the review',
  });
  if (!ok) return;
  await act(button, () => api('/api/recovery/restore', { file: c.file, sha256: c.sha256, confirm: true }), (r) => `Restored from ${r.restored}. Review the positions next.`);
  recoveryList = null;
}
async function reviewUi(button) {
  let r;
  try {
    r = await api('/api/recovery/review', {});
  } catch (e) {
    return toast(e.message, 'err');
  }
  const amount = (raw, d) => (raw == null ? '?' : (Number(raw) / 10 ** (d ?? 0)).toLocaleString());
  const ok = await modal({
    title: `Review the restored positions (from ${r.restoredFrom})`,
    body: [
      para(r.label),
      h('ol', {}, r.rows.map((x) => h('li', {}, `${x.symbol ? `$${x.symbol}` : x.mint.slice(0, 6)} (${x.mode}): recorded ${amount(x.recorded, x.decimals)}${x.note ? ` · ${x.note}` : ` · actual wallet balance ${amount(x.actual, x.decimals)}`}`))),
    ],
    confirmText: 'Finish review: resume trading',
    requireCheck: 'I checked these positions',
  });
  if (!ok) return;
  await act(button, () => api('/api/recovery/finish-review', { confirm: true }), 'Review finished. Trading resumes.');
}

async function setupAct(button, path, body) {
  setupErr = null;
  if (button) button.disabled = true;
  try {
    await api(path, body);
  } catch (e) {
    setupErr = e.message;
  }
  await refresh();
}

async function setupSubmit(text) {
  const map = { token: ['/api/setup/telegram', 'token'], helius: ['/api/setup/helius', 'key'], jupiter: ['/api/setup/jupiter', 'key'] };
  const step = map[setupStep().key];
  if (!step) return;
  setupErr = null;
  setupBusy = true;
  renderAll();
  try {
    await api(step[0], { [step[1]]: text });
  } catch (e) {
    setupErr = e.message;
  }
  setupBusy = false;
  await refresh();
}

async function finishSetup(e) {
  setupErr = null;
  e.target.disabled = true;
  try {
    await api('/api/setup/finish', {});
    toast('Alex Bot is running! Check Telegram 📱');
  } catch (err) {
    setupErr = err.message;
  }
  await refresh();
}

// ===================================================================== chatting

async function sendChat(text) {
  push({ type: 'user', text });
  busy = true;
  renderAll();
  try {
    const r = await api('/api/ai/chat', { text });
    push({ type: 'bot', text: r.text, steps: r.steps, actions: r.actions });
  } catch (e) {
    push({ type: 'bot', text: e.message, err: true });
  } finally {
    busy = false;
    renderAll();
    refresh();
  }
}

/** Without an AI key the bot still understands a few simple things. */
/** Today's numbers in one or two plain sentences (no AI needed). */
function todaySentence() {
  const r = S.today;
  if (!r) return 'No numbers for today yet.';
  if (!r.buys && !r.sells && !r.skipped) return S.wallets.length ? "Today has been quiet: none of your traders made a trade I could copy yet." : "You're not copying anyone yet. Paste a wallet address to start.";
  const parts = [`Today I copied ${r.buys} buy${r.buys === 1 ? '' : 's'} and ${r.sells} sell${r.sells === 1 ? '' : 's'}`];
  if (r.skipped) parts[0] += `, and skipped ${r.skipped} on purpose`;
  parts[0] += '.';
  if (r.sells) parts.push(`Closed profit today: ${fmt.signed(r.closedPnlSol)} SOL (${r.winners} of ${r.sells} sells in profit).`);
  if (r.best) parts.push(`Best trader today: ${r.best.name} (${fmt.signed(r.best.pnlSol)} SOL).`);
  parts.push(`Open positions: ${r.open}.`);
  return parts.join(' ');
}

async function localReply(text) {
  const l = text.toLowerCase();
  if (isAddress(text)) return push({ type: 'bot', text: 'Copy this wallet?', actions: [{ kind: 'add', address: text, label: 'Copy this wallet' }] });
  if (/position|hold|own/.test(l)) {
    openPanel('positions');
    return push({ type: 'bot', text: 'Here are your positions, on the right →' });
  }
  if (/\b(team|workers?|agents?|bots)\b|running/.test(l)) {
    openPanel('team');
    const team = S.team ?? [];
    const ok = team.filter((w) => w.status === 'ok').length;
    return push({ type: 'bot', text: team.length ? `🤖 ${ok} of ${team.length} workers are working. Each one has a light, on the right →` : 'Your team is on the right →' });
  }
  if (/today|this day|დღეს/.test(l)) return push({ type: 'bot', text: todaySentence() });
  if (/best|worst|which wallet|compare|scorecard/.test(l)) {
    openPanel('wallets');
    return push({ type: 'bot', text: 'Each wallet you copy has a scorecard (profit and wins), on the right →' });
  }
  if (/result|profit|how am i|pnl/.test(l)) {
    openPanel('results');
    return push({ type: 'bot', text: 'Your results are on the right →' });
  }
  if (/\b(resume|unpause|start buying)\b/.test(l)) {
    await api('/api/pause', { paused: false }).catch(() => {});
    return push({ type: 'bot', text: "▶️ Copying buys again." });
  }
  if (/\b(pause|stop buying)\b/.test(l)) {
    await api('/api/pause', { paused: true }).catch(() => {});
    return push({ type: 'bot', text: "⏸ Paused. I won't copy new buys (I still copy sells)." });
  }
  showAiCard = true;
  push({ type: 'bot', text: 'I can answer that once you give me a brain (an AI key, below). Until then, use the menu on the left, or paste a wallet address to copy it.' });
}

/** v4.9.5: "/resume NAME" and "/firstentry NAME [on|off]" typed in the app's chat work like in Telegram (no AI needed). */
async function walletCommand(text) {
  push({ type: 'user', text });
  const [, cmd, rest] = text.match(/^\/(resume|firstentry)\s+(.+)$/i);
  let q = rest.trim();
  let on = true;
  if (cmd.toLowerCase() === 'firstentry' && /\s+(on|off)$/i.test(q)) {
    on = /off$/i.test(q) ? false : true;
    q = q.replace(/\s+(on|off)$/i, '');
  }
  const w = S.wallets.find((x) => x.name.toLowerCase() === q.toLowerCase() || x.address === q);
  if (!w) return push({ type: 'bot', text: `No wallet called "${q}". The wallets you copy are in Wallets, on the right →`, err: true });
  try {
    if (cmd.toLowerCase() === 'resume') {
      if (!w.paused) return push({ type: 'bot', text: `${w.name} isn't paused: I'm already copying its buys.` });
      await api('/api/wallets/resume', { address: w.address });
      push({ type: 'bot', text: `▶️ Copying ${w.name}'s buys again.${w.firstEntry ? ` First-entry rule: the win count starts again (0 of ${w.winCap}).` : ''}` });
    } else {
      await api('/api/wallets/first-entry', { address: w.address, on });
      push({ type: 'bot', text: on ? `🥇 ${w.name}: first-entry rule on. I copy only its first buy of each coin, never buy that coin again, and stop copying it after ${w.winCap} win${w.winCap === 1 ? '' : 's'}.` : `${w.name}: first-entry rule off. The rug shield checks its buys like everyone else's.` });
    }
  } catch (e) {
    push({ type: 'bot', text: e.message, err: true });
  }
  refresh();
}

async function addWallet(text) {
  const [address, ...rest] = text.split(/\s+/);
  const name = rest.join(' ');
  addMode = false;
  push({ type: 'user', text });
  try {
    await api('/api/wallets/add', { address, name });
    push({ type: 'event', text: `Started copying ${name || fmt.short(address)}` });
    push({ type: 'bot', text: `👀 I'm watching ${name || 'that wallet'} now. When it buys, I'll copy it, and you'll see it here and in Telegram.` });
  } catch (e) {
    push({ type: 'bot', text: e.message, err: true });
  }
  refresh();
}

async function onSubmit(e) {
  e.preventDefault();
  const input = $('#input');
  const text = input.value.trim();
  if (!text || !S) return;
  input.value = '';
  if (!S.setupDone) return setupSubmit(text);
  if (addMode) return addWallet(text);
  if (/^\/(resume|firstentry)\s+\S/i.test(text)) return walletCommand(text);
  if (S.ai.on) return sendChat(text);
  push({ type: 'user', text });
  await localReply(text);
}

// ===================================================================== side panel ("the bot's desk")

const PANEL_TITLES = { team: 'Team', positions: 'Positions', results: 'Results', leaderboard: 'Leaderboard', wallets: 'Wallets', settings: 'Settings', money: 'Money', pc: 'This PC', traders: 'Traders' };

function openPanel(view) {
  const changed = panelView !== view;
  panelView = view;
  settingsDirty = false;
  if (changed) drafts.clear();
  $('#side').classList.remove('open');
  renderPanel(true);
  if (changed) $('#panel-body').scrollTop = 0;
}

function renderPanel(force = false) {
  const panel = $('#panel');
  panel.hidden = !panelView || !S?.setupDone;
  for (const b of document.querySelectorAll('#side-nav button[data-view]')) b.classList.toggle('on', b.dataset.view === panelView);
  for (const b of document.querySelectorAll('#tabs [data-panel]')) b.classList.toggle('on', b.dataset.panel === panelView);
  if (panel.hidden) return;
  if (!force && panel.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  $('#panel-title').textContent = PANEL_TITLES[panelView];
  const views = { team: viewTeam, positions: viewPositions, results: viewResults, leaderboard: viewCopyLeaderboard, wallets: viewWallets, settings: viewSettings, money: viewMoney, pc: viewPc, traders: viewTraders };
  fill($('#panel-body'), views[panelView]());
}

/** "just now" / "5m ago" */
const agoText = (ms) => {
  const a = fmt.ago(ms);
  return a === 'now' ? 'just now' : `${a} ago`;
};
const activeAgo = (ms) => `active ${agoText(ms)}`;

const TEAM_LIGHT = { ok: 'Working', warn: 'Needs a look', off: 'Switched off', error: 'Not working' };

/** The team: every part of the bot that runs on its own, with a light (like Grok Bot's agents). */
function viewTeam() {
  const team = S.team ?? [];
  const working = team.filter((w) => w.status === 'ok' || w.status === 'warn').length;
  const problems = team.filter((w) => w.status === 'error');
  return [
    h('div', { class: `card hero${problems.length ? ' bad' : ''}`, style: 'margin:0 0 12px' }, h('div', { class: 'title' }, problems.length ? `🔴 ${problems.length} part${problems.length === 1 ? '' : 's'} not working` : `🟢 ${working} of ${team.length} working`), h('div', { class: 'sub' }, S.pc?.windows ? 'They all run inside the Alex Bot program on this PC, so they stop when the PC is off or asleep.' : 'They all run inside the Alex Bot program on this computer.')),
    team.map((w) =>
      h(
        'div',
        { class: `item worker ${w.status}` },
        h('span', { class: 'worker-ava' }, w.emoji, h('span', { class: `light ${w.status}`, title: TEAM_LIGHT[w.status] })),
        h('div', { class: 'grow' }, h('div', { class: 'row-name' }, h('b', {}, w.name), h('span', { class: `badge state ${w.status}` }, TEAM_LIGHT[w.status])), h('div', { class: 'sub' }, w.detail), h('div', { class: 'sub faint' }, w.job, w.lastAt ? ` · ${activeAgo(S.now - w.lastAt)}` : '')),
      ),
    ),
  ];
}

/** "from niuniu · 2h · bought +3% vs them · best +45% · trailing stop on" */
function positionNote(p) {
  const parts = [`from ${p.sourceName}`, fmt.ago(S.now - p.openedAt)];
  if (p.entryGapPct != null) parts.push(`bought ${p.entryGapPct >= 0 ? '+' : ''}${p.entryGapPct}% vs them`);
  const peak = p.peakSol != null && p.costSol > 0 ? p.peakSol / p.costSol - 1 : null;
  if (peak != null && peak > 0.005) parts.push(`best ${fmt.pct(peak)}`);
  const trail = Number(S.settings.find((s) => s.name === 'trail')?.value ?? 0);
  if (trail && peak != null && peak >= 0.2) parts.push(`trailing stop on (sells below ${fmt.sol(p.peakSol * (1 - trail / 100))} SOL)`);
  return parts.join(' · ');
}

function viewPositions() {
  const modes = ['live', 'practice'].filter((m) => m === S.mode || S.positions[m].length);
  if (!modes.includes(posTab)) posTab = S.mode;
  const list = S.positions[posTab];
  const cost = list.reduce((s, p) => s + p.costSol, 0);
  const value = list.reduce((s, p) => s + (p.valueSol ?? p.costSol), 0);
  return [
    modes.length > 1 ? h('div', { class: 'btns', style: 'margin:0 0 12px' }, modes.map((m) => btn(m === 'live' ? 'Live' : 'Practice', m === posTab ? 'primary sm' : 'ghost sm', () => ((posTab = m), renderPanel(true))))) : null,
    h('div', { class: 'stat' }, h('div', {}, h('div', { class: 'k' }, 'Open'), h('div', { class: 'v' }, `${list.length}`)), h('div', {}, h('div', { class: 'k' }, 'Value vs cost'), h('div', { class: `v ${fmt.cls(value - cost)}` }, `${fmt.signed(value - cost)} SOL`))),
    list.length
      ? list.map((p) => {
          const ch = p.valueSol != null && p.costSol > 0 ? p.valueSol / p.costSol - 1 : null;
          return h(
            'div',
            { class: 'item' },
            h('div', { class: 'grow' }, h('div', {}, link(`https://dexscreener.com/solana/${p.mint}`, tokenLabel(p))), h('div', { class: 'sub' }, positionNote(p))),
            h('div', { class: 'num' }, sparkline(p.spark), h('div', {}, `${fmt.sol(p.costSol)} → ${p.valueSol != null ? fmt.sol(p.valueSol) : '…'}`), h('div', { class: `sub ${fmt.cls(ch)}` }, fmt.pct(ch))),
            p.mode === 'live' ? btn('🔒 Locked', 'ghost sm', null, { disabled: true, title: SAFETY_SALE }) : btn('Sell', 'danger sm', (e) => sellOne(e.target, p)),
          );
        })
      : h('div', { class: 'empty' }, S.wallets.length ? 'Nothing open. I buy when a wallet I copy buys.' : 'Copy a wallet first (left side), then I buy when it buys.'),
    h(
      'div',
      { class: 'btns', style: 'margin-top:12px' },
      btn('Refresh prices', 'ghost sm', (e) => act(e.target, () => api('/api/positions/values', {}), 'Prices updated')),
      list.length > 1 && posTab !== 'live'
        ? btn('Sell all', 'danger sm', async (e) => {
            if (await modal({ title: `Sell all ${list.length} ${posTab} positions?`, confirmText: 'Sell all', danger: true })) await act(e.target, () => api('/api/sell', { mode: posTab, mint: 'all' }), (r) => r.message ?? `Sold ${r.sold} of the ${r.tried} open.`);
          })
        : null,
    ),
  ];
}

async function sellOne(button, p) {
  // 4e: during an emergency stop this is a manual sale of this one position, confirmed here for this stop.
  const stop = S.emergencyStop;
  let confirm = null;
  if (stop) {
    try {
      confirm = await api('/api/sell/confirm', { mode: p.mode, mint: p.mint, openedAt: p.openedAt }); // single use, 10 minutes
    } catch (e) {
      return toast(e.message);
    }
  }
  const body = [para(`I'll sell the whole position now${p.mode === 'live' ? ' with real money' : ' (practice)'}.`)];
  if (stop) body.push(para('🛑 The emergency stop is on. This is a manual sale of this one position only. Nothing automatic runs. This confirmation works once, within 10 minutes.'));
  const ok = await modal({ title: `Sell ${tokenLabel(p)}?`, body, confirmText: 'Sell', danger: true });
  if (ok) await act(button, () => api('/api/sell', { mode: p.mode, mint: p.mint, openedAt: p.openedAt, ...(stop ? { manualDuringStop: true, stopAt: stop.at, confirmId: confirm.id } : {}) }), 'Sold. Details in Telegram.');
}

/** 4e: one click, no confirmation (stopping is always safe). */
async function emergencyStopUi(button) {
  await act(button, () => api('/api/emergency-stop', {}), (r) => (r.already ? 'The emergency stop was already on.' : `Emergency stop is on.${r.saved ? '' : " (Couldn't save it to disk yet: it holds now and saving is retried.)"}`));
}

/** 4e: lifting the stop: what resuming would do, then an explicit confirmation (two steps). */
async function resumeFromStopUi(button) {
  let offer;
  try {
    offer = await api('/api/emergency-stop/offer', {});
  } catch (e) {
    return toast(e.message);
  }
  const due = offer.due.length
    ? para(`⚠️ These would be sold right away by an automatic exit (last known price): ${offer.due.map((d) => `${d.symbol ? `$${d.symbol}` : fmt.short(d.mint)} (${d.kind})`).join(', ')}.`)
    : para('No position is past an automatic exit by the last known price.');
  const ok = await modal({
    title: 'Resume all automatic trading?',
    body: [para(`Positions held: ${offer.held}. Wallets copied: ${offer.wallets}. Copy buys, automatic exits and AI actions start again.`), due],
    confirmText: 'Yes, resume all automatic trading',
    cancelText: 'Keep the stop on',
    requireCheck: 'I understand automatic exits may sell positions right away',
  });
  if (!ok) return;
  await act(button, () => api('/api/emergency-stop/resume', { id: offer.id, confirm: true }), 'Emergency stop lifted. Automatic trading works again.');
}

function viewResults() {
  const st = S.stats[S.mode];
  const closed = st.wins + st.losses;
  return [
    h(
      'div',
      { class: 'stat' },
      h('div', {}, h('div', { class: 'k' }, `Profit (${S.mode})`), h('div', { class: `v ${fmt.cls(st.realizedSol)}` }, `${fmt.signed(st.realizedSol)} SOL`), S.solPriceUsd ? h('div', { class: 'sub' }, `≈ $${(st.realizedSol * S.solPriceUsd).toFixed(2)}`) : null),
      h('div', {}, h('div', { class: 'k' }, 'Won / closed'), h('div', { class: 'v' }, closed ? `${st.wins}/${closed}` : '–'), h('div', { class: 'sub' }, `${st.buys} buys · ${st.sells} sells · ${st.skipped ?? 0} skipped`)),
    ),
    S.today ? h('div', { class: 'card hero', style: 'margin:0 0 14px' }, h('div', { class: 'title' }, '🌙 Today'), h('div', { class: 'sub' }, todaySentence())) : null,
    copyCostView(),
    vsView(),
    h('div', { class: 'sub', style: 'margin-bottom:6px' }, 'Recent trades'),
    S.history.length
      ? S.history.slice(0, 20).map((t) =>
          h('div', { class: 'item' }, h('div', { class: 'grow' }, `${t.side === 'buy' ? '🟢 Bought' : '🔴 Sold'} `, h('b', {}, tokenLabel(t)), h('div', { class: 'sub' }, `${agoText(S.now - t.t)} · ${t.mode}`)), h('div', { class: 'num' }, h('div', {}, `${fmt.sol(t.sol)} SOL`), t.side === 'sell' ? h('div', { class: `sub ${fmt.cls(t.pnlSol)}` }, fmt.signed(t.pnlSol)) : null)),
        )
      : h('div', { class: 'empty' }, 'No trades yet.'),
    S.skips?.length ? h('div', { class: 'sub', style: 'margin:16px 0 6px' }, 'Skipped on purpose (to protect you)') : null,
    (S.skips ?? []).slice(0, 10).map((k) =>
      h('div', { class: 'item' }, h('div', { class: 'grow' }, '⏭ ', h('b', {}, tokenLabel(k)), h('div', { class: 'sub' }, `${agoText(S.now - k.t)} · from ${walletName(k.source) ?? fmt.short(k.source)} · ${k.reason}`))),
    ),
  ];
}

/** v4.11.0: the traders the bot copies, ranked by the bot's own copy results (leaderboard.js). Display only. */
function viewCopyLeaderboard() {
  if (!S.wallets.length) return h('div', { class: 'empty' }, 'Not copying anyone yet.');
  const total = S.stats[S.mode].realizedSol;
  const lb = rankCopied(S.wallets, total);
  const tags = (r) => [
    r.paused ? h('span', { class: 'badge', title: 'Its buys are not copied now' }, '⏸ paused') : null,
    r.open ? h('span', { class: 'badge' }, `${r.open} open`) : null,
  ];
  const row = (r) =>
    h(
      'li',
      { class: `lb-row${r.rank === 1 && r.profitSol > 0 ? ' first' : ''}` },
      h('span', { class: 'lb-rank' }, String(r.rank)),
      initials(r.name),
      h(
        'div',
        { class: 'grow' },
        h('div', { class: 'row-name' }, h('b', { title: `${r.name} · ${r.address}` }, r.name), tags(r)),
        r.closed ? h('div', { class: 'lb-bar', 'aria-hidden': 'true' }, h('i', { style: `width:${(r.winRate * 100).toFixed(1)}%` })) : null,
        h('div', { class: 'sub' }, r.closed ? `${r.wins} won · ${r.losses} lost${r.few ? ' · few trades' : ''}` : 'sold part of a coin, none finished yet'),
      ),
      h('div', { class: 'lb-num' }, h('div', { class: `lb-sol ${fmt.cls(r.profitSol)}` }, `${fmt.signed(r.profitSol)} SOL`), h('div', { class: 'sub' }, r.closed ? `${winRateText(r)} win rate` : '–')),
    );
  const sum = (label, v) => h('div', {}, h('span', {}, label), h('b', { class: fmt.cls(v) }, `${fmt.signed(v)} SOL`));
  return [
    h('div', { class: 'set-hint', style: 'margin-bottom:12px' }, `What the bot made by copying each trader (${S.mode}), from its closed sales. This is not the trader's own profit.`),
    lb.ranked.length ? h('ol', { class: 'lb' }, lb.ranked.map(row)) : h('div', { class: 'empty' }, 'No results yet. A trader is ranked after the first copied sale.'),
    lb.waiting.length
      ? [
          h('div', { class: 'set-title', style: 'margin:18px 0 4px' }, 'No result yet'),
          lb.waiting.map((r) =>
            h(
              'div',
              { class: 'item' },
              initials(r.name),
              h('div', { class: 'grow' }, h('div', { class: 'row-name' }, h('b', { title: r.address }, r.name), tags(r)), h('div', { class: 'sub' }, r.open ? 'waiting for the first sale' : r.skipped ? `nothing bought yet · ${r.skipped} skipped` : 'nothing copied yet')),
            ),
          ),
        ]
      : null,
    h('div', { class: 'lb-foot sub' }, sum('These traders together', lb.sumSol), Math.abs(lb.otherSol ?? 0) >= 0.00005 ? sum('Traders you removed', lb.otherSol) : null, sum('All closed sales', total)),
    h('div', { class: 'sub faint', style: 'margin-top:10px' }, `"Few trades" means under ${FEW_TRADES} finished coins: too few to judge. Coins still open are not counted.`),
  ];
}

/** Bot vs trader: on each finished coin, our result next to the trader's own, and what the difference says. */
function vsView() {
  const v = S.vs?.[S.mode];
  const head = h('div', { class: 'title' }, '🆚 Bot vs trader');
  if (!v?.trips?.length) {
    return h('div', { class: 'card', style: 'margin:0 0 14px' }, head, h('div', { class: 'sub' }, "After the first finished coins, this puts your result next to the trader's own result on the same coin, so you can see whether a loss was the trader's pick or the bot (buying after them, and your exit rules)."));
  }
  const s = v.sum;
  const summary = s.coins
    ? `On ${s.coins} finished coin${s.coins === 1 ? '' : 's'}: you ${fmt.signed(s.botSol)} SOL. With exactly the traders' own results: ${fmt.signed(s.traderSol)} SOL. So ${s.mostly}.`
    : `Waiting for the traders to sell ${s.waiting === 1 ? 'the coin' : 'the coins'} the bot already finished; their result shows up here when they do.`;
  const tagCls = (t) => (t === 'STOP' ? 'neg' : t === 'TP' || t === 'TRAIL' ? 'pos' : '');
  const tagTip = { COPIED: 'The trader sold, and the bot followed', STOP: 'Your stop-loss sold it', TP: 'Your take-profit sold it', TRAIL: 'Your trailing stop sold it', TIME: 'Your time stop sold it', MISSED: 'The bot caught a sell it had missed', YOU: 'You sold it yourself' };
  return h(
    'div',
    { class: 'card', style: 'margin:0 0 14px' },
    head,
    h('div', { class: 'sub' }, summary),
    h(
      'div',
      { class: 'vs-list' },
      v.trips.slice(0, 10).map((x) =>
        h(
          'div',
          { class: 'vs-row' },
          h('div', { class: 'vs-coin' }, h('b', {}, tokenLabel(x)), h('span', { class: `tag-s ${tagCls(x.tag)}`, title: tagTip[x.tag] ?? x.reason }, x.tag)),
          h(
            'div',
            { class: 'vs-nums' },
            h('span', {}, 'you ', h('b', { class: `mono ${fmt.cls(x.botPct)}` }, fmt.pct(x.botPct))),
            h('span', {}, 'them ', x.traderPct == null ? h('b', { class: 'mono faint' }, '–') : h('b', { class: `mono ${fmt.cls(x.traderPct)}`, title: x.approx ? 'Rough: this coin was bought before v4.7, so part of their selling was not recorded' : null }, `${x.approx ? '≈' : ''}${fmt.pct(x.traderPct)}`)),
          ),
          h('div', { class: 'vs-verdict' }, h('span', { class: 'faint' }, `${x.name ?? fmt.short(x.source)} · `), h('span', { class: x.verdictKind }, x.verdict)),
        ),
      ),
    ),
  );
}

/** Copy cost: how much worse the bot's buys were than the trader's own (price and delay). */
function copyCostView() {
  const c = S.dash?.copyCost;
  if (!c?.trades) return h('div', { class: 'card', style: 'margin:0 0 14px' }, h('div', { class: 'title' }, '⏱ Copy cost'), h('div', { class: 'sub' }, "After the first copied buys, this shows how much worse your price was than the trader's, and how many seconds later you bought."));
  const gap = c.avgGapPct;
  const lag = c.avgLagSec;
  const worst = c.wallets.find((w) => w.trades >= 2 && w.avgGapPct > 5);
  return h(
    'div',
    { class: 'card', style: 'margin:0 0 14px' },
    h('div', { class: 'title' }, '⏱ Copy cost'),
    h('div', { class: 'sub' }, `On average you bought ${gap >= 0 ? `${gap.toFixed(1)}% above` : `${Math.abs(gap).toFixed(1)}% below`} the trader's price${lag != null ? `, ${lag.toFixed(1)} s after them` : ''} (${c.trades} copies). That's about ${fmt.sol(Math.abs(c.perTradeSol))} SOL ${c.perTradeSol >= 0 ? 'lost' : 'saved'} per buy.`),
    c.wallets.length > 1 ? h('div', { class: 'cc-list' }, c.wallets.map((w) => h('div', { class: 'trip' }, h('span', {}, w.name), h('span', { class: `mono ${w.avgGapPct > 5 ? 'neg' : ''}` }, `${w.avgGapPct >= 0 ? '+' : ''}${w.avgGapPct.toFixed(1)}%`), h('span', { class: 'faint' }, w.avgLagSec != null ? `${w.avgLagSec.toFixed(1)} s later` : '')))) : null,
    worst ? h('div', { class: 'sub neg', style: 'margin-top:6px' }, `${worst.name}'s coins usually run up before your copy lands. The "no chasing" rule protects you; a smaller size for them may help.`) : null,
  );
}

const normalBuy = () => S.settings.find((s) => s.name === 'buy')?.value;

/** Ask for a wallet's own buy size (empty or 0 = the normal size). */
async function changeSize(w) {
  const input = h('input', { class: 'field', type: 'number', step: 'any', min: '0', max: '100', placeholder: `${normalBuy()} (normal)` });
  if (w.buySol) input.value = w.buySol;
  const ok = await modal({ title: `Buy size for ${w.name}`, body: [para(`SOL the bot spends each time ${w.name} buys. Leave empty or 0 to use the normal size (${normalBuy()} SOL). Tip: more on your best trader, less on new ones.`), input], confirmText: 'Save' });
  if (!ok) return;
  const r = await act(null, () => api('/api/wallets/size', { address: w.address, sol: input.value.trim() || 0 }), (x) => (x.buySol ? `${w.name}: ${x.buySol} SOL per buy` : `${w.name}: normal size`));
  if (r) refresh();
}

const normalChase = () => S.settings.find((s) => s.name === 'chase')?.value;

/** v4.9.6: ask for a wallet's own price limit (empty or 0 = the normal one). */
async function changeChase(w) {
  const input = h('input', { class: 'field', type: 'number', step: 'any', min: '0', max: '1000', placeholder: `${normalChase()} (normal)` });
  if (w.chasePct != null) input.value = w.chasePct;
  const ok = await modal({ title: `Price limit for ${w.name}`, body: [para(`I skip ${w.name}'s buy when the price is already more than this % above what ${w.name} paid. Leave empty or 0 to use the normal limit (${normalChase()}%). Other traders keep the normal limit.`), input], confirmText: 'Save' });
  if (!ok) return;
  const r = await act(null, () => api('/api/wallets/chase', { address: w.address, pct: input.value.trim() || 0 }), (x) => (x.chasePct != null ? `${w.name}: price limit +${x.chasePct}%` : `${w.name}: normal price limit`));
  if (r) refresh();
}

// ---------- wallet report card (grade a trader before copying)
let report = null; // { address, loading, data, error }
async function runReport(address) {
  address = String(address ?? '').trim();
  if (!isAddress(address)) return toast("That doesn't look like a Solana wallet address.", 'err');
  const mine = { address, loading: true, seconds: 0 };
  report = mine;
  if (panelView !== 'wallets') openPanel('wallets');
  else renderPanel(true);
  $('#panel-body').scrollTop = 0;
  // The engine runs the check in the background; we ask for the result every couple of seconds.
  const started = Date.now();
  let r = null;
  let misses = 0;
  while (report === mine && Date.now() - started < 4 * 60_000) {
    try {
      r = await api('/api/wallets/report', { address, wait: 1500, ...(r ? {} : { fresh: true }) });
      misses = 0;
    } catch (e) {
      if (++misses >= 4) {
        r = { status: 'error', error: e.message };
        break;
      }
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    if (r.status !== 'running') break;
    mine.seconds = r.seconds;
    if (panelView === 'wallets') renderPanel();
  }
  if (report !== mine) return; // closed, or another check started
  if (r?.status === 'done') report = { address, data: r };
  else report = { address, error: r?.status === 'error' ? r.error : 'The check is taking very long. Try again in a minute.' };
  if (panelView === 'wallets') renderPanel(true);
}
const GRADE_CLS = { A: 'g-a', B: 'g-a', C: 'g-c', D: 'g-d', F: 'g-f', '?': 'g-x' };
function reportView() {
  if (!report) return null;
  const head = h('div', { class: 'card-head' }, h('span', { class: 'label' }, 'Report card'), h('span', { class: 'faint mono' }, fmt.short(report.address)));
  if (report.loading) return h('div', { class: 'card report' }, head, h('div', { class: 'working' }, h('span', { class: 'spinner' }), `Reading their recent trades… ${report.seconds ? `${report.seconds} s` : ''} (can take up to a minute)`));
  if (report.error) return h('div', { class: 'card report' }, head, h('div', { class: 'sub neg' }, report.error));
  const d = report.data;
  const c = d.card;
  const icon = { good: '✓', bad: '!', info: '•' };
  const facts = [];
  if (c.finished) facts.push(`${c.finished} finished trade${c.finished === 1 ? '' : 's'}`);
  if (c.win_rate != null) facts.push(`won ${c.win_rate}%`);
  if (c.avg_result_pct != null) facts.push(`avg ${c.avg_result_pct >= 0 ? '+' : ''}${c.avg_result_pct}% per coin`);
  if (c.median_result_pct != null && (c.one_coin || Math.sign(c.median_result_pct) !== Math.sign(c.avg_result_pct ?? 0))) facts.push(`typical coin ${c.median_result_pct >= 0 ? '+' : ''}${c.median_result_pct}%`);
  if (d.lookedBackHours != null) facts.push(`last ${d.lookedBackHours} h`);
  return h(
    'div',
    { class: 'card report' },
    head,
    h('div', { class: 'grade-row' }, h('span', { class: `grade ${GRADE_CLS[c.grade] ?? 'g-x'}` }, c.grade), h('div', { class: 'grow' }, h('b', {}, c.verdict), facts.length ? h('div', { class: 'faint' }, facts.join(' · ')) : null)),
    c.money ? h('div', { class: 'sub' }, moneyLine(c.money), c.confidence ? h('span', { class: 'faint' }, ` · confidence ${c.confidence}`) : null) : null,
    h('ul', { class: 'reasons' }, c.reasons.map((r) => h('li', { class: r.kind }, h('i', {}, icon[r.kind] ?? '•'), r.text))),
    d.trips?.length
      ? h('div', { class: 'trips' }, d.trips.map((x) => h('div', { class: 'trip' }, h('span', {}, String(x.token ?? '').startsWith('$') ? x.token : fmt.short(x.token)), h('span', { class: `mono ${fmt.cls(x.result_pct)}` }, `${x.result_pct >= 0 ? '+' : ''}${x.result_pct}%`), h('span', { class: 'faint' }, x.hold_min != null ? (x.hold_min < 90 ? `held ${x.hold_min} min` : `held ${Math.round(x.hold_min / 60)} h`) : ''))))
      : null,
    h('div', { class: 'faint', style: 'margin-top:8px' }, "Rough: only their recent Solana trades. Past results don't promise future ones."),
    h(
      'div',
      { class: 'btns' },
      d.alreadyCopied
        ? h('span', { class: 'sub' }, 'You already copy this wallet.')
        : btn('Copy this wallet', c.grade === 'D' || c.grade === 'F' || c.grade === '?' ? 'ghost sm' : 'primary sm', async (e) => {
            const r = await act(e.target, () => api('/api/wallets/add', { address: d.address, name: '' }), 'Now copying this wallet');
            if (r) push({ type: 'event', text: `Started copying ${fmt.short(d.address)} (grade ${c.grade})` });
          }),
      btn('Close', 'ghost sm', () => ((report = null), renderPanel(true))),
    ),
  );
}

/** Ask for a new name for a copied wallet. */
async function renameWallet(w) {
  const input = h('input', { class: 'field', type: 'text', maxlength: '30', autocomplete: 'off', spellcheck: 'false', value: w.name });
  const asked = modal({ title: `Rename ${w.name}`, body: [para('A name you will recognize, like their Fomo name. Their results and settings stay the same.'), input], confirmText: 'Save' });
  input.focus();
  input.select();
  const ok = await asked;
  if (!ok) return;
  const r = await act(null, () => api('/api/wallets/rename', { address: w.address, name: input.value }), (x) => `Renamed to ${x.name}`);
  if (r) refresh();
}

async function resumeWallet(button, w) {
  const r = await act(button, () => api('/api/wallets/resume', { address: w.address }), `Copying ${w.name}'s buys again`);
  if (r) push({ type: 'event', text: `Copying ${w.name} again` });
}

/** v4.9.5: the first-entry rule for one wallet. Turning it on asks first (the wash and top-up checks stop applying to it). */
async function toggleFirstEntry(el, w) {
  if (!w.firstEntry) {
    const ok = await modal({
      title: `First-entry rule for ${w.name}?`,
      body: [
        para(`I copy only ${w.name}'s first buy of each coin and never buy that coin again. After ${w.winCap} win${w.winCap === 1 ? '' : 's'} I stop copying it until you turn it back on (Copy again, or type /resume ${w.name}).`),
        para(h('span', { class: 'sub' }, "The rug shield's wash-trade and top-up checks don't apply to its buys (they would skip every one); the per-trader limits, the crash exit and the circuit breaker still do. The replay of wallet6's Nov–Dec history lost money with this rule: see the v4.9.5 notes.")),
      ],
      confirmText: 'Turn it on',
    });
    if (!ok) return;
  }
  const r = await act(el, () => api('/api/wallets/first-entry', { address: w.address, on: !w.firstEntry }), w.firstEntry ? `${w.name}: first-entry rule off` : `${w.name}: first-entry rule on`);
  if (r) push({ type: 'event', text: w.firstEntry ? `${w.name}: first-entry rule off` : `${w.name}: first-entry rule on (stop after ${w.winCap} win${w.winCap === 1 ? '' : 's'})` });
}

function viewWallets() {
  const check = drafts.field(h('input', { class: 'field', type: 'text', placeholder: 'Any wallet address', autocomplete: 'off', spellcheck: 'false' }), 'wal:check');
  const address = drafts.field(h('input', { class: 'field', type: 'text', placeholder: 'Wallet address to copy', autocomplete: 'off', spellcheck: 'false' }), 'wal:address');
  const name = drafts.field(h('input', { class: 'field', type: 'text', placeholder: 'Name (optional)', maxlength: '30', autocomplete: 'off' }), 'wal:name');
  return [
    h('div', { class: 'set-title' }, '🔍 Check a trader before copying'),
    h('div', { class: 'set-hint', style: 'margin-bottom:8px' }, 'Grades their recent trades A–F: win rate, average result, how long they hold.'),
    h('div', { class: 'btns', style: 'margin:0 0 10px' }, check, btn('Check', 'primary', () => runReport(check.value))),
    reportView(),
    h('div', { class: 'set-title', style: 'margin-top:16px' }, '＋ Copy a wallet'),
    h('div', { class: 'form', style: 'margin-top:8px' }, address, h('div', { class: 'btns', style: 'margin:0' }, name, btn('Check first', 'ghost', () => runReport(address.value)), btn('Copy', 'primary', async (e) => {
      const r = await act(e.target, () => api('/api/wallets/add', { address: address.value.trim(), name: name.value.trim() }), 'Now copying this wallet');
      if (r) {
        drafts.clear('wal:address');
        drafts.clear('wal:name');
        push({ type: 'event', text: `Started copying ${name.value.trim() || fmt.short(address.value.trim())}` });
      }
    }))),
    h('div', { style: 'margin-top:14px' }),
    S.wallets.length
      ? S.wallets.map((w) =>
          h(
            'div',
            { class: 'item' },
            initials(w.name),
            h(
              'div',
              { class: 'grow' },
              h('div', { class: 'row-name' }, h('b', {}, w.name), w.fomo ? h('span', { class: 'sub' }, '· Fomo') : null, scoreBadge(w.score)),
              h('div', { class: 'sub' }, link(`https://solscan.io/account/${w.address}`, fmt.short(w.address)), w.open ? ` · ${w.open} open` : ''),
              h('div', { class: 'sub' }, scoreLine(w.score)),
              h('div', { class: 'sub' }, `${w.size ? fmt.sol(w.size.sol) : w.buySol ?? normalBuy()} SOL per copied buy (${w.size?.why ?? (w.buySol ? 'its own size' : 'normal size')}) · `, h('a', { href: '#', onclick: (e) => (e.preventDefault(), changeSize(w)) }, 'change'), ' · ', h('a', { href: '#', onclick: (e) => (e.preventDefault(), runReport(w.address)) }, 'report card'), ' · ', h('a', { href: '#', onclick: (e) => (e.preventDefault(), renameWallet(w)) }, 'rename')),
              h('div', { class: 'sub' }, `Price limit +${w.chasePct ?? normalChase()}% (${w.chasePct != null ? 'its own' : 'normal'}) · `, h('a', { href: '#', onclick: (e) => (e.preventDefault(), changeChase(w)) }, 'change')),
              w.exitRule ? h('div', { class: 'sub' }, `Own take-profit: sells ${w.exitRule.share >= 100 ? 'all' : `${w.exitRule.share}%`} at +${w.exitRule.at}%${w.exitRule.share >= 100 ? '' : `, the rest when it sells${w.exitRule.trail > 0 ? ` or ${w.exitRule.trail}% below the peak` : ''}`}`) : null,
              w.coinRules?.pools != null || w.coinRules?.mcap != null || w.coinRules?.mcapMin != null
                ? h('div', { class: 'sub' }, ['Own coin rules:', w.coinRules.pools != null ? `pool coins ${w.coinRules.pools ? 'copied' : 'skipped'}` : null, w.coinRules.mcapMin != null ? `market cap from ${w.coinRules.mcapMin} SOL` : null, w.coinRules.mcap != null ? `market cap under ${w.coinRules.mcap} SOL` : null].filter(Boolean).join(' · ').replace(': ·', ':'))
                : null,
              w.paused
                ? h(
                    'div',
                    { class: 'paused-note' },
                    h(
                      'span',
                      {},
                      w.pausedWhy === 'rug'
                        ? `🧯 Paused by the rug shield${w.rugWhy ? `: ${w.rugWhy}` : ''}. Its buys are not copied; its sells still are.`
                        : w.pausedWhy === 'wincap'
                          ? `🏁 Stopped by the first-entry rule after ${w.feWins} win${w.feWins === 1 ? '' : 's'}. Its buys are not copied; its sells still are. Copy again (or type /resume ${w.name}) and the win count starts again.`
                          : '⏸ Paused: it lost too many times in a row, so I stopped copying its buys. Its sells are still copied.',
                    ),
                    btn('Copy again', 'primary sm', (e) => resumeWallet(e.target, w)),
                  )
                : null,
              w.losing && !w.paused ? h('div', { class: 'sub neg' }, '⚠️ Copying this wallet keeps losing. Think about removing it.') : null,
              // v4.9.5 first-entry rule: only its first buy of each coin, never that coin again, stop after N wins.
              h(
                'div',
                { class: 'sub' },
                w.firstEntry ? `🥇 First-entry rule: only its first buy of each coin · wins ${w.feWins} of ${w.winCap} · ` : '',
                h('a', { href: '#', title: 'Copy only its first buy of each coin, never buy that coin again, and stop after 1 or 2 wins (setting in Rug shield)', onclick: (e) => (e.preventDefault(), toggleFirstEntry(e.target, w)) }, w.firstEntry ? 'turn the rule off' : 'first-entry rule…'),
              ),
            ),
            btn('Remove', 'ghost sm', async (e) => {
              const ok = await modal({ title: `Stop copying ${w.name}?`, body: [para(w.open ? `${w.open} position(s) came from this wallet. Their sells won't be copied any more.` : "I'll stop copying their trades.")], confirmText: 'Stop copying', danger: true });
              if (ok && (await act(e.target, () => api('/api/wallets/remove', { address: w.address })))) push({ type: 'event', text: `Stopped copying ${w.name}` });
            }),
          ),
        )
      : h('div', { class: 'empty' }, 'Not copying anyone yet. It can be a Fomo trader or any Solana wallet.'),
  ];
}

const SETTING_GROUPS = [
  ['buy', '🟢 Buying', 'How much the bot spends when it copies.'],
  ['protect', '🛡 Protection', 'Stops the most common ways copy-bots lose money.'],
  ['sell', '🔴 Selling', 'The bot copies the trader\'s sells (unless you turn that off below). These are extra exits.'],
  ['rug', '🧯 Rug shield', "Checks the trader's own buy before copying it, limits what one trader can hold, and stops copying a trader at its first rug."],
  ['report', '🌅 Reports', 'Short messages in Telegram. The evening summary is separate.'],
];

function viewSettings() {
  const row = (s) => {
    if (s.toggle) {
      const box = drafts.field(h('input', { type: 'checkbox', class: 'switch', 'data-name': s.name, 'data-toggle': '1', onchange: () => (settingsDirty = true) }), `set:${s.name}`, !!Number(s.value));
      return h('label', { class: 'setting' }, h('span', { class: 'grow' }, h('b', {}, s.short ?? s.label), s.hint ? h('span', { class: 'set-hint' }, s.hint) : null), box);
    }
    const i = drafts.field(h('input', { class: 'field', type: 'number', step: s.int ? '1' : 'any', min: s.min, max: s.max, 'data-name': s.name, oninput: () => (settingsDirty = true) }), `set:${s.name}`, s.value);
    return h('label', { class: 'setting' }, h('span', { class: 'grow' }, h('b', {}, s.short ?? s.label), s.hint ? h('span', { class: 'set-hint' }, s.hint) : null), i);
  };
  const known = new Set(SETTING_GROUPS.map((g) => g[0]));
  const groups = SETTING_GROUPS.map(([id, title, sub]) => [title, sub, S.settings.filter((s) => s.group === id)]);
  const other = S.settings.filter((s) => !known.has(s.group));
  if (other.length) groups.push(['Other', '', other]);
  return [
    groups.map(([title, sub, list]) => (list.length ? h('div', { class: 'set-group' }, h('div', { class: 'set-title' }, title), sub ? h('div', { class: 'set-hint' }, sub) : null, h('div', { class: 'form' }, list.map(row))) : null)),
    h('div', { class: 'btns', style: 'margin-top:14px' }, btn('Save settings', 'primary', async (e) => {
      const values = Object.fromEntries([...document.querySelectorAll('#panel-body input[data-name]')].map((i) => [i.dataset.name, i.dataset.toggle ? (i.checked ? '1' : '0') : i.value]));
      if (await act(e.target, () => api('/api/settings', { values }), 'Settings saved')) {
        settingsDirty = false;
        drafts.clear('set:');
      }
    })),
  ];
}

const LIVE_LOCKED = 'This version is practice only: live trading is locked, so the bot never trades with real money.';
function viewMoney() {
  const live = S.mode === 'live';
  const action = moneyAction({ mode: S.mode, liveLock: S.safety?.liveLock });
  return [
    h('div', { class: 'stat' }, h('div', {}, h('div', { class: 'k' }, 'Mode'), h('div', { class: 'v' }, live ? '💰 Live' : '🧪 Practice')), h('div', {}, h('div', { class: 'k' }, 'Bot wallet'), h('div', { class: 'v' }, S.wallet.balanceSol != null ? `${fmt.sol(S.wallet.balanceSol)} SOL` : '–'))),
    h('div', { class: 'sub' }, 'Bot wallet address (send SOL here from Phantom or an exchange):'),
    h('div', { class: 'address', style: 'margin:6px 0 10px' }, S.wallet.address),
    h(
      'div',
      { class: 'btns' },
      btn('Copy address', 'ghost sm', () => navigator.clipboard.writeText(S.wallet.address).then(() => toast('Address copied'))),
      link(`https://solscan.io/account/${S.wallet.address}`, 'Solscan'),
    ),
    h(
      'div',
      { class: 'btns', style: 'margin-top:16px' },
      action === 'back-to-practice' ? btn('🧪 Back to practice', '', (e) => act(e.target, () => api('/api/mode', { mode: 'practice' }), 'Back to practice mode')) : action === 'go-live' ? btn('💰 Switch to real money…', 'primary', goLive) : btn('🔒 Real money is locked', 'ghost', null, { disabled: true, title: LIVE_LOCKED }),
      btn('🔑 Open in Phantom…', 'ghost', showKey),
    ),
    action === 'locked' ? h('p', { class: 'sub' }, LIVE_LOCKED) : null,
  ];
}

async function goLive(e) {
  let bal;
  try {
    bal = await api('/api/balance', {});
  } catch (err) {
    return toast(err.message, 'err');
  }
  if (!bal.ok) {
    return modal({ title: 'Fund the bot wallet first', body: [para(`The bot wallet has ${fmt.sol(bal.balanceSol)} SOL. Live mode needs at least ${fmt.sol(bal.neededSol)} SOL (one buy plus a little for fees).`), para('Send SOL from Phantom or an exchange to:'), h('div', { class: 'secret' }, bal.address)], cancelText: null });
  }
  const s = Object.fromEntries(S.settings.map((x) => [x.name, x.value]));
  const ok = await modal({
    title: '⚠️ Use real money?',
    body: [para(`I'll trade with the SOL in my wallet (${fmt.sol(bal.balanceSol)} SOL now): ${s.buy} SOL per copied buy, at most ${s.daily} SOL a day, at most ${s.maxpos} tokens at once.`), para('Memecoins can drop to zero within minutes. Only use money you can afford to lose. You can switch back to practice at any time.'), para('After any restart, Alex Bot returns to practice mode. Fresh explicit confirmation is required before new live purchases.')],
    confirmText: 'Switch to real money',
    danger: true,
    requireCheck: 'I understand I can lose this money',
  });
  if (ok && (await act(e.target, () => api('/api/mode', { mode: 'live', confirm: true }), 'Live mode is ON. After any restart, Alex Bot returns to practice mode. Fresh explicit confirmation is required before new live purchases.'))) push({ type: 'event', text: 'Switched to LIVE mode (real money)' });
}

async function showKey() {
  const ok = await modal({
    title: '🔑 Open the bot wallet in Phantom',
    body: [para("This shows the bot wallet's private key so you can import it into Phantom."), para(h('b', {}, 'Anyone who sees this key can take the money in the wallet.'), ' Make sure nobody is watching your screen, and never send it to anyone or paste it into Telegram.')],
    confirmText: 'Show the key',
    danger: true,
    requireCheck: 'Nobody else can see my screen',
  });
  if (!ok) return;
  try {
    const { privateKey } = await api('/api/wallet/key', { confirm: true });
    await modal({
      title: 'Bot wallet private key',
      body: [h('div', { class: 'secret' }, privateKey), btn('Copy key', 'ghost sm', () => navigator.clipboard.writeText(privateKey).then(() => toast('Key copied. Paste it into Phantom.'))), para(h('span', { class: 'sub' }, 'In Phantom: tap your account at the top → Add account → Import private key → Solana → paste.'))],
      confirmText: 'Done, hide it',
      cancelText: null,
    });
  } catch (e) {
    toast(e.message, 'err');
  }
}

let tiTab = 'leaderboard'; // 'week', 'portfolio' or 'alerts'
let tiMore = {}; // portfolio / alerts: { loading, data, error }
async function loadTiMore(kind) {
  tiMore[kind] = { loading: true };
  try {
    tiMore[kind] = { data: await api(`/api/ti/${kind}`, {}) };
  } catch (e) {
    tiMore[kind] = { error: e.message };
  }
  if (panelView === 'traders' && tiTab === kind) renderPanel(true);
}
const tiTable = (head, rows) => h('div', { class: 'ti-wrap' }, h('table', { class: 'ti-table' }, h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, c)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((v) => h('td', {}, v)))))));
const tiWho = (a, names = {}) => (a.w == null ? 'the bot' : a.name ?? names[a.w] ?? `${a.w.slice(0, 4)}…${a.w.slice(-4)}`);

function viewPortfolio() {
  const st = tiMore.portfolio;
  if (!st) loadTiMore('portfolio');
  const d = st?.data;
  if (!d) return h('div', { class: 'sub' }, st?.error ? `Could not load: ${st.error}` : 'Adding up the practice portfolio…');
  const contrib = d.month.byTrader.map((t) => [tiWho(t, d.names), tiSol(d.week.byTrader.find((x) => x.w === t.w)?.realizedSol ?? 0), tiSol(t.realizedSol)]);
  return [
    h('div', { class: 'tip' }, h('div', { class: 'sub' }, d.note)),
    tiTable(['Figure', 'This week', 'Last 4 weeks'], portfolioTable(d)),
    contrib.length ? [h('div', { class: 'row-name', style: 'margin:14px 0 6px' }, h('b', {}, 'Contribution (realized, practice)')), tiTable(['Trader', 'This week', 'Last 4 weeks'], contrib)] : [],
    h('div', { class: 'sub', style: 'margin-top:10px' }, d.diversification.tooEarly ? `Diversification: too early (needs ${d.diversification.minWeeks} complete weeks of results).` : `Most alike weekly results: ${d.diversification.pairs.slice(0, 3).map((p) => `${tiWho({ w: p.a }, d.names)} / ${tiWho({ w: p.b }, d.names)} ${Math.round(p.r * 100) / 100}`).join(' · ')}`),
    d.incompleteWeeks.length ? h('div', { class: 'sub' }, `Incomplete weeks: ${d.incompleteWeeks.join(', ')}`) : [],
  ];
}

function viewAlerts() {
  const st = tiMore.alerts;
  if (!st) loadTiMore('alerts');
  const d = st?.data;
  if (!d) return h('div', { class: 'sub' }, st?.error ? `Could not load: ${st.error}` : 'Loading alerts…');
  const when = (t) => new Date(t).toLocaleString();
  return [
    h('div', { class: 'tip' }, h('div', { class: 'sub' }, d.note)),
    h('div', { class: 'row-name', style: 'margin:0 0 6px' }, h('b', {}, d.active.length ? `Active (${d.active.length})` : 'No active alerts')),
    d.active.map((a) => h('div', { class: 'sub' }, `⚠️ ${tiWho(a)} — ${a.label}: ${a.values} · since ${when(a.t)}`)),
    d.recent.some((a) => a.cleared != null) ? [h('div', { class: 'row-name', style: 'margin:14px 0 6px' }, h('b', {}, 'Recently cleared')), d.recent.filter((a) => a.cleared != null).map((a) => h('div', { class: 'sub faint' }, `${tiWho(a)} — ${a.label}: ${when(a.t)} → cleared ${when(a.cleared)}`))] : [],
    h('div', { class: 'row-name', style: 'margin:14px 0 6px' }, h('b', {}, 'Rules (default thresholds, read-only)')),
    tiTable(['Rule', 'Fires when', 'Clears when'], d.rules.map((r) => [r.label, r.fires, r.clears])),
    h('div', { class: 'sub faint' }, 'At most one alert per trader and rule a day, and ten an hour on Telegram. Provisional traders raise none.'),
  ];
}
let tiWeek = null; // { loading, data, error, at }
async function loadWeek(key = null) {
  tiWeek = { ...tiWeek, loading: true };
  try {
    tiWeek = { data: await api('/api/ti/week', key ? { key } : {}), at: Date.now() };
  } catch (e) {
    tiWeek = { error: e.message, at: Date.now() };
  }
  if (panelView === 'traders') renderPanel(true);
}

function viewWeek() {
  if (!tiWeek) loadWeek();
  const d = tiWeek?.data;
  if (!d) return h('div', { class: 'sub' }, tiWeek?.error ? `Could not load: ${tiWeek.error}` : 'Loading the weekly reports…');
  if (d.corrupt) return h('div', { class: 'sub' }, 'This week\'s saved report is damaged. It was kept as it is (a copy was set aside) and is not shown.');
  const w = d.week;
  if (!w) return h('div', { class: 'sub' }, 'No weekly report yet. The first one is saved after Monday 00:00 (Tbilisi time) once the bot has watched a week.');
  const i = d.weeks.indexOf(w.week);
  const nav = h('div', { class: 'btns', style: 'margin:0 0 8px' }, btn('◀ Older', 'ghost sm', () => loadWeek(d.weeks[i - 1]), i > 0 ? {} : { disabled: true }), h('b', {}, ` ${w.week} `), btn('Newer ▶', 'ghost sm', () => loadWeek(d.weeks[i + 1]), i < d.weeks.length - 1 ? {} : { disabled: true }));
  return [
    nav,
    w.late ? h('div', { class: 'sub' }, '⚠️ The bot was off at the cut-off, so coins still held are unavailable and no ranks were frozen.') : [],
    w.traders.some((t) => !t.complete) ? h('div', { class: 'sub' }, '⚠️ Incomplete weeks are marked: the bot was not watching the whole week. Nothing is filled in.') : [],
    w.traders.length
      ? h('div', { class: 'ti-wrap' }, h('table', { class: 'ti-table' }, h('thead', {}, h('tr', {}, WEEK_COLUMNS.map((c) => h('th', {}, c)))), h('tbody', {}, w.traders.map((t) => h('tr', { class: t.complete ? '' : 'prov' }, weekRow(t).map((v) => h('td', {}, v)))))))
      : h('div', { class: 'sub' }, 'No copied traders that week.'),
  ];
}

/** The Excel workbook from the engine, saved by the browser (a copy stays in data/ti/exports). */
async function downloadExcel(e) {
  const b = e.currentTarget;
  b.disabled = true;
  try {
    const { file, name } = await api('/api/ti/export', {});
    if (!file) throw new Error('The engine did not send the Excel file.');
    const url = URL.createObjectURL(file);
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toast(`Saved ${name} (a copy is kept in data/ti/exports).`);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    b.disabled = false;
  }
}

let traders = null; // { loading, data, error, at }
async function loadTraders(fresh = false) {
  if (traders?.loading) return;
  traders = { ...traders, loading: true };
  try {
    traders = { data: await api('/api/ti/leaderboard', fresh ? { fresh: true } : {}), at: Date.now() };
  } catch (e) {
    traders = { error: e.message, at: Date.now() };
  }
  if (panelView === 'traders') renderPanel(true);
}

/** Trader Intelligence: the leaderboard of copied wallets (information only). */
function viewTraders() {
  const tabs = h('div', { class: 'btns', style: 'margin:0 0 10px' }, btn('30-day score', tiTab === 'leaderboard' ? 'sm' : 'ghost sm', () => ((tiTab = 'leaderboard'), renderPanel(true))), btn('Weekly report', tiTab === 'week' ? 'sm' : 'ghost sm', () => ((tiTab = 'week'), (tiWeek = null), renderPanel(true))), btn('Portfolio', tiTab === 'portfolio' ? 'sm' : 'ghost sm', () => ((tiTab = 'portfolio'), (tiMore.portfolio = null), renderPanel(true))), btn('Alerts', tiTab === 'alerts' ? 'sm' : 'ghost sm', () => ((tiTab = 'alerts'), (tiMore.alerts = null), renderPanel(true))), btn('⬇ Excel', 'ghost sm', downloadExcel));
  const views = { week: viewWeek, portfolio: viewPortfolio, alerts: viewAlerts };
  return [tabs, (views[tiTab] ?? viewLeaderboard)()];
}

function viewLeaderboard() {
  if (!traders || (!traders.loading && Date.now() - traders.at > 10 * 60_000)) loadTraders();
  const d = traders?.data;
  const head = h('div', { class: 'row-name', style: 'margin:0 0 10px' }, h('b', {}, d ? `Last ${d.window?.days ?? 30} days` : 'Leaderboard'), btn(traders?.loading ? 'Working…' : 'Refresh', 'ghost sm', () => loadTraders(true), traders?.loading ? { disabled: true } : {}));
  if (!d) return [head, h('div', { class: 'sub' }, traders?.error ? `Could not load: ${traders.error}` : 'Working out the rankings…')];
  return [
    head,
    h('div', { class: 'tip' }, h('div', { class: 'sub' }, d.note)),
    d.ranked.length
      ? h('div', { class: 'ti-wrap' }, h('table', { class: 'ti-table' }, h('thead', {}, h('tr', {}, LEADER_COLUMNS.map((c) => h('th', {}, c)))), h('tbody', {}, d.ranked.map((r) => h('tr', { class: r.provisional ? 'prov' : '' }, leaderRow(r).map((v) => h('td', {}, v)))))))
      : h('div', { class: 'sub' }, 'No trader has a finished trade in this window yet.'),
    d.notRanked?.length ? [h('div', { class: 'row-name', style: 'margin:14px 0 6px' }, h('b', {}, 'Not ranked')), d.notRanked.map((n) => h('div', { class: 'sub' }, `${n.name ?? n.wallet}: ${n.reason}`))] : [],
    d.unreadableLines || d.droppedRows ? h('div', { class: 'sub faint' }, `Data warnings: ${d.unreadableLines ?? 0} unreadable line(s), ${d.droppedRows ?? 0} dropped row(s).`) : [],
  ];
}

function viewPc() {
  const tip = (title, text) => h('div', { class: 'tip' }, h('b', {}, title), h('div', { class: 'sub' }, text));
  return [
    tip('🖥 Icon on your desktop', 'In the alex-bot folder: hold Shift, right-click "Start Alex Bot" → Send to → Desktop (create shortcut).'),
    tip('😴 Keep the PC awake', 'I stop while the PC sleeps. Settings → System → Power → Screen and sleep → "When plugged in, put my device to sleep after": Never.'),
    tip('🚀 Start with Windows (optional)', 'Press Windows + R, type shell:startup, press Enter, and copy the Alex Bot desktop icon into that folder.'),
    tip('⬛ The black window', "It's my engine. Keep it open (minimized is fine). Closing it stops me."),
  ];
}

const COLORS = ['#e11d48', '#0d9488', '#c026d3', '#2563eb', '#0891b2', '#16a34a', '#ea580c', '#7c3aed'];
function initials(name) {
  const n = String(name || '?');
  let hash = 0;
  for (const c of n) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  const letters = n.split(/[\s_-]+/).filter(Boolean).map((p) => p[0]).join('').slice(0, 2).toUpperCase() || n.slice(0, 2).toUpperCase();
  return h('span', { class: 'initials', style: `background:${COLORS[hash % COLORS.length]}` }, letters);
}

// ===================================================================== Overview: the terminal dashboard

let tab = store.get('alexbot.tab.v1', 'overview');
const sigs = {}; // what each Overview part last showed, so moving parts (radar, ticker) don't restart
function once(key, sig, fn) {
  if (sigs[key] === sig) return;
  sigs[key] = sig;
  fn();
}
const minute = () => Math.floor(Date.now() / 60000);
const usd = (sol) => (S?.solPriceUsd && Number.isFinite(sol) ? sol * S.solPriceUsd : null);
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}
const hhmmss = (t) => new Date(t).toLocaleTimeString('en-GB', { hour12: false });
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
function hashOf(str) {
  let x = 0;
  for (const c of String(str)) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return x;
}
const colorOf = (name) => COLORS[hashOf(name) % COLORS.length];
const settingVal = (name) => S.settings.find((x) => x.name === name)?.value ?? 0;
const modeHistory = () => S.history.filter((x) => x.mode === S.mode);
const modeSkips = () => (S.skips ?? []).filter((x) => !x.mode || x.mode === S.mode);
const teamOf = (id) => (S.team ?? []).find((w) => w.id === id);
/** Static markup with numbers only (no user text), so innerHTML is safe here. */
function svgEl(markup, cls) {
  const span = h('span', { class: cls });
  span.innerHTML = markup;
  return span;
}

/** A tiny price line for the last hour (value ÷ cost samples, one a minute). */
function sparkline(points) {
  if (!points || points.length < 2) return h('span', { class: 'spark none', title: 'Price history starts after a couple of minutes' }, '·····');
  const W = 64;
  const H = 20;
  const lo = Math.min(...points, 1);
  const hi = Math.max(...points, 1);
  const span = hi - lo || 0.01;
  const X = (i) => ((i / (points.length - 1)) * W).toFixed(1);
  const Y = (v) => (H - 2 - ((v - lo) / span) * (H - 4)).toFixed(1);
  const d = points.map((v, i) => `${i ? 'L' : 'M'}${X(i)},${Y(v)}`).join(' ');
  const up = points[points.length - 1] >= 1;
  return svgEl(`<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><line x1="0" x2="${W}" y1="${Y(1)}" y2="${Y(1)}" class="base"/><path d="${d}" class="${up ? 'up' : 'down'}"/></svg>`, 'spark');
}

// ---------- sounds and Windows pop-ups for trades
let soundOn = store.get('alexbot.sound.v1', true);
let audioCtx = null;
function beep(kind) {
  if (!soundOn) return;
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const notes = kind === 'buy' ? [660, 880] : kind === 'win' ? [523, 659, 784] : [440, 349];
    notes.forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t0 = audioCtx.currentTime + i * 0.12;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.16, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0);
      o.stop(t0 + 0.22);
    });
  } catch {}
}
function popup(title, body) {
  try {
    if (soundOn && 'Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) new Notification(title, { body, icon: '/icon-192.png?v=gold', silent: true });
  } catch {}
}
function tradeAlert(tr) {
  const sell = tr.side === 'sell';
  beep(sell ? (tr.pnlSol >= 0 ? 'win' : 'loss') : 'buy');
  popup(sell ? `Sold ${tokenLabel(tr)} · ${fmt.signed(tr.pnlSol)} SOL` : `Copied ${tokenLabel(tr)}`, sell ? `${tr.mode} · ${tr.reason ?? ''}` : `${fmt.sol(tr.sol)} SOL · from ${walletName(tr.source) ?? 'a wallet you copy'} · ${tr.mode}`);
}
async function toggleSound() {
  soundOn = !soundOn;
  store.set('alexbot.sound.v1', soundOn);
  if (soundOn && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission().catch(() => {});
  if (soundOn) beep('buy');
  toast(soundOn ? 'Sounds and pop-ups on' : 'Sounds and pop-ups off');
  renderHead();
}
// Browsers only allow sound after you click something on the page once.
document.addEventListener(
  'pointerdown',
  () => {
    try {
      if (soundOn && !audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } catch {}
  },
  { once: true },
);

/** Panic button: sell every open position in the current mode now. */
async function sellEverything(button) {
  const n = S.positions[S.mode].length;
  const live = S.mode === 'live';
  const ok = await modal({ title: `Sell all ${n} position${n === 1 ? '' : 's'} now?`, body: [para(`I'll sell every open ${live ? 'LIVE (real money)' : 'practice'} position right away, at whatever price the market gives. This can't be undone.`)], confirmText: 'Sell everything', danger: true });
  if (ok) await act(button, () => api('/api/sell', { mode: S.mode, mint: 'all' }), (r) => `${r.message ?? `Sold ${r.sold} of the ${r.tried} open.`} Details in Telegram.`);
}

function setTab(next) {
  tab = next === 'chat' ? 'chat' : 'overview';
  store.set('alexbot.tab.v1', tab);
  $('#side').classList.remove('open');
  renderTabs();
  if (tab === 'chat') {
    renderTranscript(true, true);
    renderComposer();
  } else {
    renderTranscript(); // empties the chat that is no longer on screen (L21)
    renderOverview(true);
  }
}

function renderTabs() {
  const done = !!S?.setupDone;
  const t = done ? tab : 'chat';
  $('#tabs').hidden = !done;
  $('#ticker').hidden = !done;
  $('#overview').hidden = t !== 'overview';
  $('#chat').hidden = t !== 'chat';
  for (const b of document.querySelectorAll('[data-tab]')) b.classList.toggle('on', b.dataset.tab === t);
  for (const b of document.querySelectorAll('#tabs [data-panel]')) b.classList.toggle('on', b.dataset.panel === panelView);
}

function renderTopStatus() {
  const box = $('#top-status');
  if (!S?.setupDone) return fill(box);
  const live = S.mode === 'live';
  const st = !S.feed ? ['off', 'Reconnecting'] : S.paused ? ['paused', 'Paused'] : [live ? 'live' : 'on', live ? 'Live · real money' : 'Practice'];
  const bal = S.wallet.balanceSol;
  once('top', JSON.stringify([st, S.wallet.address, bal, S.version]), () =>
    fill(
      box,
      h('span', { class: `st ${st[0]}` }, h('i'), st[1]),
      h('span', { class: 'st mono', id: 'uptime', title: 'How long Alex Bot has been running' }, clock(Date.now() - (S.dash?.startedAt ?? Date.now()))),
      h('button', { type: 'button', class: 'st mono', title: 'Bot wallet', onclick: () => openPanel('money') }, `${fmt.short(S.wallet.address)} · ${bal != null ? fmt.sol(bal) : '–'} SOL`),
      S.version ? h('span', { class: 'st mono ver', title: 'Alex Bot version' }, `v${S.version}`) : null,
    ),
  );
}
setInterval(() => {
  const u = $('#uptime');
  if (u && S?.dash?.startedAt) u.textContent = clock(Date.now() - S.dash.startedAt);
}, 1000);

function renderTicker() {
  if (!S?.setupDone) return;
  const items = [];
  const seen = new Set();
  for (const p of S.positions[S.mode]) {
    seen.add(p.mint);
    const ch = p.valueSol != null && p.costSol > 0 ? p.valueSol / p.costSol - 1 : null;
    items.push({ label: tokenLabel(p), note: 'holding', text: ch == null ? 'pricing…' : fmt.pct(ch), cls: fmt.cls(ch) });
  }
  for (const tk of S.dash.tokens) {
    if (seen.has(tk.mint)) continue;
    items.push({ label: tokenLabel(tk), note: 'closed', text: `${fmt.signed(tk.pnlSol)} SOL`, cls: fmt.cls(tk.pnlSol) });
  }
  once('ticker', JSON.stringify(items), () => {
    const track = $('#ticker-track');
    if (!items.length) {
      track.classList.remove('run');
      return fill(track, h('span', { class: 'tick empty' }, 'No coins yet · coins show up here when the wallets you copy trade'));
    }
    const chip = (it) => h('span', { class: 'tick' }, h('b', {}, it.label), h('span', { class: 'faint' }, it.note), h('span', { class: it.cls }, it.text));
    // Repeat so the strip is long enough, then twice more for a seamless loop.
    const reps = Math.max(1, Math.ceil(8 / items.length));
    const lap = Array.from({ length: reps }, () => items).flat();
    fill(track, lap.map(chip), lap.map(chip));
    track.style.setProperty('--dur', `${Math.max(20, lap.length * 5)}s`);
    track.classList.add('run');
  });
}

/** Today's result, big: the one number a beginner wants first. */
function todayChip() {
  const r = S.today;
  if (!r) return null;
  if (!r.sells) return h('div', { class: 'today flat' }, h('span', {}, 'Today'), h('b', {}, r.buys ? `${r.buys} copied` : 'no trades yet'));
  return h('div', { class: `today ${fmt.cls(r.closedPnlSol) || 'flat'}` }, h('span', {}, 'Today'), h('b', {}, `${r.closedPnlSol > 0 ? '▲ ' : r.closedPnlSol < 0 ? '▼ ' : ''}${fmt.signed(r.closedPnlSol)} SOL`));
}

function bigMoney(x, sol) {
  if (x == null) return h('span', { class: 'big' }, `${fmt.signed(sol)}`, h('small', {}, ' SOL'));
  const a = Math.abs(x);
  return h('span', { class: 'big' }, `${x < 0 ? '−' : ''}$${Math.floor(a).toLocaleString('en-US')}`, h('small', {}, (a % 1).toFixed(2).slice(1)));
}

function chartMarkup(m) {
  const line = m.pts.map((p, i) => `${i ? 'L' : 'M'}${xOf(m, p.t).toFixed(1)},${yOf(m, p.v).toFixed(1)}`).join(' ');
  const area = `${line} L${m.W},${m.H} L0,${m.H} Z`;
  const zero = yOf(m, 0).toFixed(1);
  return `<svg viewBox="0 0 ${m.W} ${m.H}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffc83d" stop-opacity="0.4"/><stop offset="1" stop-color="#ffc83d" stop-opacity="0"/></linearGradient></defs><line class="zero" x1="0" x2="${m.W}" y1="${zero}" y2="${zero}"/><path class="area" d="${area}" fill="url(#eqfill)"/><path class="line" d="${line}"/></svg>`;
}

// The time shown on the profit line: '1h' | '24h' | '7d' | 'All', or a dragged { from, to }.
let chartRange = 'All';
function setChartRange(r) {
  chartRange = r;
  renderEquity();
}

/** Pointing at the line shows the nearest closed trade; dragging across it zooms in; double-click shows all. */
function chartHover(model) {
  const dot = h('i', { class: 'hover-dot' });
  const tip = h('div', { class: 'chart-tip' });
  const band = h('div', { class: 'sel-band', hidden: true });
  const hit = h('div', { class: 'chart-hit', title: 'Point at the line to see the closed profit. Drag across it to zoom in; double-click to see all of it.' }, band, dot, tip);
  const span = model.t1 - model.t0;
  const clamp = (f) => Math.min(1, Math.max(0, f));
  const fx = (e) => {
    const r = hit.getBoundingClientRect();
    return r.width ? (e.clientX - r.left) / r.width : 0;
  };
  let start = null;
  const show = (f) => {
    const p = pointAt(model, f);
    dot.style.left = `${(p.fx * 100).toFixed(2)}%`;
    dot.style.top = `${(p.fy * 100).toFixed(2)}%`;
    tip.replaceChildren(h('b', { class: fmt.cls(p.v) }, `${fmt.signed(p.v)} SOL`), h('span', {}, timeLabel(p.t, span)));
    tip.style.left = `${(Math.min(0.86, Math.max(0.14, p.fx)) * 100).toFixed(2)}%`;
    hit.classList.add('on');
  };
  hit.addEventListener('pointerdown', (e) => {
    start = fx(e);
    hit.setPointerCapture?.(e.pointerId);
    show(start);
  });
  hit.addEventListener('pointermove', (e) => {
    const f = fx(e);
    show(f);
    if (start == null) return;
    const [a, b] = [clamp(start), clamp(f)].sort((x, y) => x - y);
    band.style.left = `${(a * 100).toFixed(2)}%`;
    band.style.width = `${((b - a) * 100).toFixed(2)}%`;
    band.hidden = b - a < 0.02;
  });
  hit.addEventListener('pointerup', (e) => {
    const zoom = start == null ? null : zoomFromDrag(model, start, fx(e));
    start = null;
    band.hidden = true;
    if (zoom) setChartRange(zoom);
  });
  hit.addEventListener('pointercancel', () => {
    start = null;
    band.hidden = true;
    hit.classList.remove('on');
  });
  hit.addEventListener('pointerleave', (e) => {
    if (start == null && e.pointerType !== 'touch') hit.classList.remove('on');
  });
  hit.addEventListener('dblclick', () => setChartRange('All'));
  return hit;
}

function renderProfitLine(d) {
  once('eq-chart', JSON.stringify([S.mode, d.curve, chartRange, minute()]), () => {
    const model = chartModel(d.curve, { range: chartRange });
    const span = model.t1 - model.t0;
    const last = model.pts[model.pts.length - 1];
    const zoomed = typeof chartRange === 'object';
    const ranges = h(
      'div',
      { class: 'range', role: 'group', 'aria-label': 'Time shown on the profit line' },
      RANGES.map(([k]) => h('button', { type: 'button', class: chartRange === k ? 'on' : '', 'aria-pressed': chartRange === k ? 'true' : 'false', onclick: () => setChartRange(k) }, k)),
      zoomed ? h('button', { type: 'button', class: 'reset', onclick: () => setChartRange('All') }, 'Reset zoom') : null,
    );
    fill(
      $('#eq-chart'),
      svgEl(chartMarkup(model), 'chart'),
      h('i', { class: 'end-dot', style: `top:calc((100% - 18px) * ${(yOf(model, last.v) / model.H).toFixed(3)})` }),
      chartHover(model),
      h('div', { class: 'axis' }, h('span', {}, timeLabel(model.t0, span)), d.curve.length < 2 ? h('span', {}, 'the line grows with every closed trade') : ranges, h('span', {}, timeLabel(model.t1, span))),
    );
  });
}

const ring = (frac, cls) => svgEl(`<svg viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="14" class="bg"/><circle cx="18" cy="18" r="14" class="fg" stroke-dasharray="${(Math.max(0, Math.min(1, frac)) * 88).toFixed(1)} 88" transform="rotate(-90 18 18)"/></svg>`, `ring ${cls}`);
const bars = () => svgEl('<svg viewBox="0 0 36 36" aria-hidden="true"><rect x="6" y="20" width="5" height="10"/><rect x="13" y="12" width="5" height="18"/><rect x="20" y="16" width="5" height="14"/><rect x="27" y="8" width="5" height="22"/></svg>', 'ring bars');

function renderEquity() {
  const d = S.dash;
  const st = S.stats[S.mode];
  const live = S.mode === 'live';
  const open = S.positions[S.mode];
  let openPnl = 0;
  let openVal = 0;
  for (const p of open) {
    const v = p.valueSol ?? p.costSol;
    openVal += v;
    if (p.valueSol != null) openPnl += p.valueSol - p.costSol;
  }
  const total = d.realizedSol + openPnl;
  const equitySol = (S.wallet.balanceSol ?? 0) + openVal;
  const bigSol = live ? equitySol : total;
  const closed = st.wins + st.losses;
  renderProfitLine(d);
  once('eq', JSON.stringify([S.mode, bigSol, d.realizedSol, openPnl, open.length, st, S.solPriceUsd, S.today, minute()]), () => {
    fill(
      $('#eq-top'),
      h(
        'div',
        { class: 'eq-left' },
        h('div', { class: 'card-head' }, h('span', { class: 'label' }, live ? 'Equity' : 'Practice profit'), h('span', { class: 'faint' }, `${open.length} open · ${st.sells} closed`)),
        h('div', { class: 'eq-big' }, bigMoney(usd(bigSol), bigSol)),
        h(
          'div',
          { class: 'eq-chips' },
          h('span', { class: `chip-s ${fmt.cls(d.realizedSol) || 'flat'}` }, `closed ${fmt.signed(d.realizedSol)} SOL`),
          h('span', { class: `chip-s ${fmt.cls(openPnl) || 'flat'}` }, `open ${fmt.signed(openPnl)} SOL`),
          live ? h('span', { class: 'faint' }, `${fmt.sol(equitySol)} SOL in the bot`) : h('span', { class: 'faint' }, 'pretend money, real prices'),
        ),
      ),
      h('div', { class: 'eq-right' }, h('span', { class: `mode-pill ${S.mode}` }, live ? 'Live' : 'Practice'), todayChip()),
    );
    const winPct = closed ? st.wins / closed : null;
    const stat = (icon, k, v, sub, vcls = '') => h('div', { class: 'eq-stat' }, icon, h('div', {}, h('div', { class: 'k' }, k), h('div', { class: `v ${vcls}` }, v), h('div', { class: 'faint' }, sub)));
    fill(
      $('#eq-stats'),
      stat(ring(st.buys + st.skipped ? st.buys / (st.buys + st.skipped) : 0, 'red'), 'Copied', `${st.buys}`, `${st.skipped} skipped on purpose`),
      stat(ring(winPct ?? 0, 'green'), 'Win rate', winPct == null ? '–' : `${Math.round(winPct * 100)}%`, `${st.wins}W · ${st.losses}L`),
      stat(svgEl('<svg viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="13"/><path d="M18 10l2.4 5 5.4.6-4 3.7 1.1 5.3L18 22l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z"/></svg>', 'ring star'), 'Best trade', d.best ? `${fmt.signed(d.best.pnlSol)} SOL` : '–', d.best ? tokenLabel(d.best) : 'no closed trades yet', d.best ? fmt.cls(d.best.pnlSol) : ''),
      stat(bars(), 'Max drawdown', d.maxDrawdownSol < 0 ? `${fmt.sol(d.maxDrawdownSol)} SOL` : '0', 'biggest dip from a high', d.maxDrawdownSol < 0 ? 'neg' : ''),
    );
  });
}

function renderRadar() {
  const d = S.dash;
  const now = Date.now();
  const lastOf = (w) => Math.max(w.last?.t ?? 0, d.activity?.[w.address] ?? 0);
  once('radar', JSON.stringify([S.wallets.map((w) => [w.address, w.name, w.last?.t, w.last?.side, w.last?.symbol, d.activity?.[w.address], w.paused]), minute()]), () => {
    $('#radar-count').textContent = `${S.wallets.length} watched`;
    if (!S.wallets.length) {
      fill($('#radar-dots'), h('div', { class: 'radar-empty' }, h('div', {}, 'No wallets on the radar yet'), btn('＋ Copy a wallet', 'primary sm', startAdd)));
    } else {
      // Only the 3 most recent traders get a label, so busy radars stay readable (the rest show it on hover).
      const labelled = new Set([...S.wallets].sort((a, b) => lastOf(b) - lastOf(a)).slice(0, 3).map((w) => w.address));
      fill(
        $('#radar-dots'),
        S.wallets.map((w, i) => {
          const t = lastOf(w);
          const age = t ? now - t : Infinity;
          const r = (age < 600e3 ? 0.28 : age < 3600e3 ? 0.48 : age < 86400e3 ? 0.66 : 0.84) + (i % 3) * 0.05;
          const a = ((hashOf(w.address) % 360) * Math.PI) / 180;
          const x = 50 + Math.cos(a) * r * 47;
          const y = 50 + Math.sin(a) * r * 47;
          const what = w.paused ? 'paused' : w.last ? `${w.last.side === 'buy' ? 'bought' : 'sold'} ${tokenLabel(w.last)}` : t ? 'active' : 'quiet';
          return h(
            'button',
            { type: 'button', class: `blip${labelled.has(w.address) ? '' : ' nolabel'}${w.paused ? ' paused' : ''}${age < 600e3 && !w.paused ? ' hot' : ''}${x > 62 || (x > 38 && i % 2 === 1) ? ' left' : ''}`, style: `left:${x.toFixed(1)}%;top:${y.toFixed(1)}%;--c:${colorOf(w.name)}`, title: `${w.name}: ${what}${t ? ` (${fmt.ago(age)} ago)` : ''}`, onclick: () => openPanel('wallets') },
            h('i'),
            h('span', { class: 'blip-label' }, h('b', {}, w.name), ` ${what}`),
          );
        }),
      );
    }
    fill($('#radar-foot'), h('span', {}, `sweep · ${d.seen.txSeen} transactions read`), h('span', { class: 'pos' }, `${S.today?.buys ?? 0} copied today`));
  });
}

const AGENTS = [
  { id: 'watcher', name: 'Watcher', emoji: '👀', color: '#3b82f6', job: 'reads their trades', value: () => S.dash.seen.txSeen },
  { id: 'guard', name: 'Guard', emoji: '🛡', color: '#f59e0b', job: 'scam filter · no chasing', value: () => S.stats[S.mode].skipped },
  { id: 'copier', name: 'Copier', emoji: '⚡', color: '#22c55e', job: 'copies buys and sells', value: () => S.stats[S.mode].buys },
  { id: 'exits', name: 'Exit checker', emoji: '📉', color: '#a855f7', job: 'stop-loss · trail', value: () => S.stats[S.mode].sells },
  { id: 'watchdog', name: 'Watchdog', emoji: '🐕', color: '#ec4899', job: 'keeps it all running', value: () => (teamOf('watchdog')?.status === 'ok' ? '✓' : '!') },
];

function agentSub(id) {
  if (id === 'guard') {
    const k = modeSkips()[0];
    if (k) return `${tokenLabel(k)} · ${k.reason.split(/[:(]/)[0].trim()}`;
  }
  if (id === 'copier') {
    const b = modeHistory().find((x) => x.side === 'buy');
    if (b) return `${tokenLabel(b)} · ${fmt.sol(b.sol)} SOL · ${fmt.ago(Date.now() - b.t)}`;
  }
  if (id === 'exits') {
    const s = modeHistory().find((x) => x.side === 'sell');
    if (s) return `${tokenLabel(s)} · ${fmt.signed(s.pnlSol)} SOL`;
  }
  return teamOf(id)?.detail ?? '';
}

function renderAgents() {
  const lastBuy = modeHistory().find((x) => x.side === 'buy');
  const hot = lastBuy && Date.now() - lastBuy.t < 180e3 ? 'copier' : null;
  const rows = AGENTS.map((a) => ({ ...a, status: teamOf(a.id)?.status ?? 'off', v: a.value(), sub: agentSub(a.id) }));
  once('agents', JSON.stringify([rows.map((r) => [r.status, r.v, r.sub]), hot]), () =>
    fill(
      $('#ov-agents'),
      h(
        'div',
        { class: 'agent-row' },
        rows.map((a) =>
          h(
            'button',
            { type: 'button', class: `agent ${a.status}${hot === a.id ? ' hot' : ''}`, style: `--c:${a.color}`, onclick: () => openPanel('team'), title: TEAM_LIGHT[a.status] },
            h('div', { class: 'agent-top' }, h('span', { class: 'agent-ic' }, a.emoji), h('div', { class: 'grow' }, h('b', {}, a.name), h('div', { class: 'faint' }, a.job)), h('span', { class: 'agent-v' }, typeof a.v === 'number' ? a.v.toLocaleString('en-US') : a.v)),
            h('div', { class: 'agent-sub' }, h('i', { class: `light-s ${a.status}` }), h('span', {}, a.sub)),
          ),
        ),
      ),
      h('div', { class: 'pipe' }, h('i'), h('i'), h('i')),
    ),
  );
}

function exitTag(reason = '') {
  if (/stop-loss/.test(reason)) return ['STOP', 'neg'];
  if (/take-profit/.test(reason)) return ['TP ✓', 'pos'];
  if (/trailing/.test(reason)) return ['TRAIL', 'pos'];
  if (/^time stop/.test(reason)) return ['TIME', ''];
  if (/no longer holds/.test(reason)) return ['MISSED', ''];
  if (/^you /.test(reason)) return ['YOU', ''];
  return ['COPIED', ''];
}

function renderPositionsTable() {
  const open = S.positions[S.mode];
  const closed = modeHistory().filter((x) => x.side === 'sell');
  once('pos', JSON.stringify([open.map((p) => [p.mint, p.costSol, p.valueSol, p.spark?.length, p.spark?.at(-1)]), closed.slice(0, 8).map((x) => x.t), S.mode]), () => {
    $('#pos-count').textContent = `${open.length} open · ${S.stats[S.mode].sells} closed`;
    const head = h('div', { class: 'tr th' }, h('span', {}, 'Coin'), h('span', {}, 'Last hour'), h('span', {}, 'Size'), h('span', {}, 'P&L'), h('span', {}, 'Status'));
    const coin = (x) => h('a', { class: 'coin', href: `https://dexscreener.com/solana/${x.mint}`, target: '_blank', rel: 'noopener noreferrer', title: 'Open the chart' }, h('i', { style: `--c:${colorOf(x.mint)}` }), tokenLabel(x));
    const rows = [];
    for (const p of open) {
      const pnl = p.valueSol != null ? p.valueSol - p.costSol : null;
      if (rows.length >= 6) break;
      rows.push(h('div', { class: 'tr' }, coin(p), sparkline(p.spark), h('span', { class: 'mono' }, `${fmt.sol(p.costSol)} SOL`), h('span', { class: `mono ${fmt.cls(pnl)}` }, pnl == null ? '…' : `${fmt.signed(pnl)} (${fmt.pct(pnl / p.costSol)})`), h('span', { class: 'tag-s open' }, 'OPEN')));
    }
    for (const x of closed.slice(0, Math.max(0, 6 - rows.length))) {
      const [tag, cls] = exitTag(x.reason);
      rows.push(h('div', { class: 'tr done' }, coin(x), h('span', { class: 'faint' }, 'closed'), h('span', { class: 'mono' }, `${fmt.sol(x.sol)} SOL`), h('span', { class: `mono ${fmt.cls(x.pnlSol)}` }, fmt.signed(x.pnlSol)), h('span', { class: `tag-s ${cls}`, title: x.reason }, tag)));
    }
    fill($('#ov-positions'), rows.length ? [head, rows] : h('div', { class: 'empty' }, 'Nothing yet. Positions show up when a wallet you copy buys.'));
  });
}

/** Squarified treemap: big profits and losses get big tiles. Sizes are in the box's own units. */
function squarify(items, W, H) {
  const total = items.reduce((a, v) => a + v.size, 0) || 1;
  let rest = items.map((v) => ({ ...v, area: (v.size / total) * W * H }));
  let x = 0;
  let y = 0;
  let w = W;
  let hh = H;
  const out = [];
  const worst = (row, side) => {
    const s = row.reduce((a, v) => a + v.area, 0);
    const mx = Math.max(...row.map((v) => v.area));
    const mn = Math.min(...row.map((v) => v.area));
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
  };
  while (rest.length) {
    const side = Math.min(w, hh);
    let row = [rest[0]];
    let i = 1;
    while (i < rest.length && worst([...row, rest[i]], side) <= worst(row, side)) row = [...row, rest[i++]];
    const s = row.reduce((a, v) => a + v.area, 0);
    if (w >= hh) {
      const rw = s / hh;
      let yy = y;
      for (const v of row) {
        const rh = v.area / rw;
        out.push({ ...v, x, y: yy, w: rw, h: rh });
        yy += rh;
      }
      x += rw;
      w -= rw;
    } else {
      const rh = s / w;
      let xx = x;
      for (const v of row) {
        const rw = v.area / rh;
        out.push({ ...v, x: xx, y, w: rw, h: rh });
        xx += rw;
      }
      y += rh;
      hh -= rh;
    }
    rest = rest.slice(i);
  }
  return out;
}

function renderMap() {
  const toks = S.dash.tokens;
  const box = $('#ov-map');
  const W = box.clientWidth || 320;
  const H = box.clientHeight || 200;
  once('map', JSON.stringify([toks.map((t) => [t.mint, t.pnlSol.toFixed(6), t.open]), W, H]), () => {
    const sum = toks.reduce((a, t) => a + t.pnlSol, 0);
    const sumEl = $('#map-sum');
    sumEl.textContent = toks.length ? `${fmt.signed(sum)} SOL` : '';
    sumEl.className = fmt.cls(sum) || 'faint';
    if (!toks.length) return fill(box, h('div', { class: 'empty' }, 'Profit per coin shows here after the first trades.'));
    const max = Math.max(...toks.map((t) => Math.abs(t.pnlSol))) || 1;
    const items = toks.map((t) => ({ ...t, size: Math.max(Math.abs(t.pnlSol), max * 0.06) }));
    const tiles = squarify(items, W, H);
    fill(
      box,
      tiles.map((t) => {
        const strength = 0.35 + 0.55 * (Math.abs(t.pnlSol) / max);
        const cls = t.pnlSol > 0 ? 'up' : t.pnlSol < 0 ? 'down' : 'flat';
        const big = t.w > 70 && t.h > 44;
        return h(
          'div',
          { class: `tile ${cls}`, style: `left:${(t.x / W) * 100}%;top:${(t.y / H) * 100}%;width:${(t.w / W) * 100}%;height:${(t.h / H) * 100}%;--a:${strength.toFixed(2)}`, title: `${tokenLabel(t)}: ${fmt.signed(t.pnlSol)} SOL${t.open ? ' (still open)' : ''}` },
          big ? [h('b', {}, tokenLabel(t)), h('span', {}, `${fmt.signed(t.pnlSol)}`)] : null,
        );
      }),
    );
  });
}

function renderLog() {
  const lines = [
    ...modeHistory().map((x) =>
      x.side === 'buy'
        ? { t: x.t, who: 'COPIER', cls: 'copier', text: `copied ${tokenLabel(x)} ${fmt.sol(x.sol)} SOL ← ${walletName(x.source) ?? fmt.short(x.source)}` }
        : { t: x.t, who: 'EXIT', cls: 'exit', text: `sold ${tokenLabel(x)} ${fmt.signed(x.pnlSol)} SOL · ${x.reason ?? ''}` },
    ),
    ...modeSkips().map((k) => ({ t: k.t, who: 'GUARD', cls: 'guard', text: `skipped ${tokenLabel(k)} · ${k.reason}` })),
  ]
    .sort((a, b) => b.t - a.t)
    .slice(0, 18);
  const st = S.stats[S.mode];
  once('log', JSON.stringify([lines.map((l) => l.t + l.text), S.dash.seen.txSeen, S.wallets.length, S.feed]), () => {
    $('#log-skips').textContent = st.skipped ? `${st.skipped} skipped` : '';
    const ln = (t, who, cls, text) => h('div', { class: 'ln' }, h('span', { class: 'ts' }, hhmmss(t)), h('b', { class: cls }, who), h('span', { class: 'tx' }, text));
    fill(
      $('#ov-log'),
      ln(Date.now(), 'WATCHER', 'watcher', S.feed ? `scanning ${S.wallets.length} wallet${S.wallets.length === 1 ? '' : 's'} · ${S.dash.seen.txSeen} txs read` : 'reconnecting to Solana…'),
      lines.map((l) => ln(l.t, l.who, l.cls, l.text)),
      lines.length ? null : h('div', { class: 'ln faint' }, 'Copies, sells and skipped coins appear here live.'),
    );
  });
}

function renderOverview(force = false) {
  if (!S?.setupDone || tab !== 'overview') return;
  if (force) for (const k of ['eq', 'radar', 'agents', 'pos', 'map', 'log']) delete sigs[k];
  renderEquity();
  renderRadar();
  renderAgents();
  renderPositionsTable();
  renderMap();
  renderLog();
}

/** Sidebar extras: counts next to the menu, the agents, and the bot wallet card. */
function renderSideExtras() {
  const done = S?.setupDone;
  document.body.classList.toggle('dash', !!done);
  $('#nav-label').hidden = !done;
  $('#agents-label').hidden = !done;
  $('#wallet-card').hidden = !done;
  if (!done) return fill($('#side-agents'));
  const st = S.stats[S.mode];
  const team = S.team ?? [];
  const PROTECT = ['safety', 'chase', 'dip', 'onlypump', 'nopool', 'maxmcap', 'maxrise5', 'sl', 'tp', 'trail', 'timestop', 'maxloss', 'ladder', 'autopause', 'maxcoin', 'rugshield', 'wash', 'tradermax', 'crash', 'rugpause', 'awake'];
  const protections = PROTECT.filter((n) => Number(settingVal(n)) > 0).length;
  const set = (id, text, cls = '') => {
    const el = $(`#${id}`);
    if (el && el.textContent !== text) el.textContent = text;
    if (el) el.className = cls;
  };
  set('n-positions', String(S.positions[S.mode].length));
  set('n-results', st.sells ? fmt.signed(st.realizedSol) : '', fmt.cls(st.realizedSol));
  set('n-leaderboard', S.wallets.length ? `${rankCopied(S.wallets).ranked.length}/${S.wallets.length}` : '');
  set('n-wallets', String(S.wallets.length));
  set('n-settings', `${protections}/${PROTECT.length}`);
  set('n-team', `${team.filter((w) => w.status === 'ok').length}/${team.length}`);
  set('n-money', S.wallet.balanceSol != null ? fmt.sol(S.wallet.balanceSol) : '');
  const shown = AGENTS.map((a) => teamOf(a.id)).filter(Boolean);
  once('side-agents', JSON.stringify(team.map((w) => [w.id, w.status, w.detail])), () =>
    fill(
      $('#side-agents'),
      shown.map((w) => h('button', { type: 'button', class: 'agent-li', onclick: () => openPanel('team'), title: `${w.name}: ${TEAM_LIGHT[w.status]}` }, h('span', { class: 'agent-li-ic' }, w.emoji, h('i', { class: `light-s ${w.status}` })), h('span', { class: 'grow' }, h('b', {}, w.name), h('span', { class: 'faint' }, w.detail)))),
      team.length > shown.length ? h('button', { type: 'button', class: 'agent-more', onclick: () => openPanel('team') }, `+ ${team.length - shown.length} more workers`) : null,
    ),
  );
  const bal = S.wallet.balanceSol;
  once('wallet-card', JSON.stringify([bal, S.mode, S.solPriceUsd, S.wallet.address]), () =>
    fill(
      $('#wallet-card'),
      h('button', { type: 'button', class: 'wc', onclick: () => openPanel('money') }, h('span', { class: 'ava-wrap small wc-ava' }, avatar()), h('span', { class: 'grow' }, h('b', {}, 'Bot wallet'), h('span', { class: 'faint mono' }, fmt.short(S.wallet.address)))),
      h('div', { class: 'wc-big' }, bal != null ? fmt.sol(bal) : '–', h('small', {}, ' SOL')),
      h('div', { class: 'faint' }, `${usd(bal) != null ? `$${usd(bal).toFixed(2)} · ` : ''}${S.mode === 'live' ? 'live, real money' : 'practice mode'}`),
    ),
  );
}

/** A small card in the corner when a trade happens while you look at the Overview. */
function notifyTrade(tr) {
  if (tab !== 'overview') return;
  const box = $('#notifs');
  const sell = tr.side === 'sell';
  const el = h('div', { class: `notif ${sell ? fmt.cls(tr.pnlSol) || 'flat' : 'buy'}` }, h('b', {}, sell ? `Sold ${tokenLabel(tr)}` : `Copied ${tokenLabel(tr)}`), h('span', {}, sell ? `${fmt.signed(tr.pnlSol)} SOL` : `${fmt.sol(tr.sol)} SOL · ${walletName(tr.source) ?? ''}`));
  box.append(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.remove(), 6000);
}

/** Start-up screen: the glowing bot and what it switched on. Shown once per window. */
function showBoot() {
  if (!S?.setupDone || sessionStorage.getItem('alexbot.booted')) return;
  try {
    sessionStorage.setItem('alexbot.booted', '1');
  } catch {}
  const exits = ['sl', 'tp', 'trail', 'ladder', 'timestop'].some((n) => Number(settingVal(n)) > 0);
  const checks = [
    [S.feed, S.feed ? `live feed · ${S.wallets.length} wallet${S.wallets.length === 1 ? '' : 's'}` : 'live feed · connecting…'],
    [!!S.telegram?.username, S.telegram?.username ? `phone app · @${S.telegram.username}` : 'phone app'],
    [Number(settingVal('safety')) > 0, Number(settingVal('safety')) > 0 ? `scam guard · no chasing over +${settingVal('chase')}%` : 'scam guard · off'],
    [exits ? true : null, exits ? 'auto exit · on' : 'auto exit · follows their sells'],
    [S.ai.on ? true : null, S.ai.on ? `AI brain · ${S.ai.label}` : 'AI brain · off'],
    [null, `wallet · ${S.wallet.balanceSol != null ? fmt.sol(S.wallet.balanceSol) : '–'} SOL · ${S.mode === 'live' ? 'LIVE' : 'practice'}`],
  ];
  const el = $('#boot');
  const big = avaWrap('huge', 'working');
  fill(
    el,
    h(
      'div',
      { class: 'boot-inner' },
      h('div', { class: 'boot-orb' }, h('div', { class: 'orbit' }), big),
      h('h1', {}, h('img', { src: '/icon.svg?v=gold', width: 34, height: 34, alt: '' }), 'Alex Bot'),
      h('span', { class: 'tag' }, S.version ? `copy terminal · v${S.version}` : 'copy terminal'),
      h('ul', { class: 'boot-list' }, checks.map(([ok, text], i) => h('li', { class: ok === false ? 'off' : ok ? 'ok' : 'info', style: `animation-delay:${(0.2 + i * 0.2).toFixed(2)}s` }, h('i'), text))),
      h('div', { class: 'boot-sync' }, 'syncing wallets', h('span', { class: 'dots' }, '...')),
    ),
  );
  el.hidden = false;
  const close = () => {
    if (el.hidden) return;
    el.classList.add('out');
    setTimeout(() => {
      el.hidden = true;
      el.classList.remove('out');
    }, 450);
  };
  el.onclick = close;
  setTimeout(close, 2700);
}

// ===================================================================== rendering

function presence() {
  const dot = (cls) => h('span', { class: `dot ${cls}` });
  if (!S.setupDone && S.safeStop) return [dot('paused'), 'Stopped safely · recovery needed'];
  if (!S.setupDone && S.lockRefused) return [dot('paused'), 'Not started · another copy is running'];
  if (!S.setupDone) return [dot('paused'), `Setting up · step ${setupStep().n} of 4`];
  if (S.emergencyStop) return [dot('off'), 'Emergency stop · nothing automatic runs'];
  if (!S.feed) return [dot('off'), 'Reconnecting to Solana…'];
  if (S.paused) return [dot('paused'), 'Paused · not copying buys'];
  const n = S.wallets.length;
  const r = S.today;
  const today = r && r.sells ? h('span', { class: fmt.cls(r.closedPnlSol) }, ` · today ${fmt.signed(r.closedPnlSol)} SOL`) : r && r.buys ? ` · today ${r.buys} copied` : null;
  const limit = r?.lossLimitHit ? h('span', { class: 'neg' }, ' · loss limit hit, no buys today') : null;
  return [dot(''), n ? `Watching ${n} wallet${n === 1 ? '' : 's'}` : 'Ready · no wallets yet', S.mode === 'live' ? ' · 💰 LIVE' : ' · 🧪 practice', today, limit];
}

function renderHead() {
  setAva($('#head-ava'));
  setAva($('#me-ava'));
  fill($('#presence'), presence());
  const acts = [];
  if (S.setupDone) {
    const open = S.positions[S.mode].length;
    if (S.emergencyStop) {
      // 4e: the stop's banner and the only way out (two steps); "Sell all" is not offered during the stop.
      acts.push(h('span', { class: 'chip-s neg', title: S.emergencyStop.rules }, '🛑 EMERGENCY STOP'));
      acts.push(btn('▶ Resume automatic trading…', 'sm', (e) => resumeFromStopUi(e.target)));
    } else {
      acts.push(btn('🛑 Emergency stop', 'danger sm', (e) => emergencyStopUi(e.target), { title: 'Stops copy buys, automatic exits, retries and AI actions at once. Your positions are kept.' }));
      if (open) acts.push(btn(`Sell all (${open})`, 'danger sm', (e) => sellEverything(e.target)));
    }
    acts.push(btn(S.paused ? '▶ Resume' : '⏸ Pause', S.paused ? 'primary sm' : 'sm', (e) => act(e.target, () => api('/api/pause', { paused: !S.paused }), S.paused ? 'Copying buys again' : 'Paused: no new buys')));
    const soundTitle = soundOn ? 'Sounds and pop-ups are on (click to turn off)' : 'Sounds and pop-ups are off (click to turn on)';
    acts.push(h('button', { type: 'button', class: 'icon-btn', title: soundTitle, 'aria-label': soundTitle, onclick: toggleSound }, lineIcon(soundOn ? ICONS.bell : ICONS.bellOff)));
    acts.push(h('button', { type: 'button', class: 'icon-btn', title: 'Show / hide the side panel', 'aria-label': 'Show / hide the side panel', onclick: () => (panelView ? ((panelView = null), renderPanel()) : openPanel('team')) }, lineIcon(ICONS.panel)));
  }
  acts.push(h('button', { type: 'button', class: 'icon-btn', title: 'Quit Alex Bot', 'aria-label': 'Quit Alex Bot', onclick: quitApp }, lineIcon(ICONS.power)));
  fill($('#head-actions'), acts);
}

/** A line icon (stroke drawn in the page's colours) for the round icon buttons. */
const lineIcon = (d) => svgEl(`<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`, 'ic-wrap');
const ICONS = {
  bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  bellOff: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z"/><path d="M10 20.5a2 2 0 0 0 4 0"/><path d="M4 4l16 16"/>',
  panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>',
  power: '<path d="M12 3.5v8"/><path d="M7.2 6.7a7 7 0 1 0 9.6 0"/>',
};

/** A small "+0.012 · 3/4" badge: closed profit and wins/closed trades from copying this wallet. */
function scoreBadge(sc) {
  if (!sc) return null;
  const closed = sc.wins + sc.losses;
  if (!closed) return sc.buys ? h('span', { class: 'badge', title: 'Copied buys still open' }, `${sc.buys} open`) : null;
  return h('span', { class: `badge ${fmt.cls(sc.realizedSol)}`, title: `Closed profit from copying this wallet (${S.mode}) · won ${sc.wins} of ${closed}` }, `${fmt.signed(sc.realizedSol)} · ${sc.wins}/${closed}`);
}

/** The full scorecard for one copied wallet (Wallets panel). */
function scoreLine(sc) {
  if (!sc || !(sc.buys || sc.skipped)) return 'No copied trades yet';
  const closed = sc.wins + sc.losses;
  const parts = [`${sc.buys} copied`];
  if (closed) parts.push(`won ${sc.wins}/${closed} (${Math.round((sc.wins / closed) * 100)}%)`, `${fmt.signed(sc.realizedSol)} SOL`);
  if (sc.skipped) parts.push(`${sc.skipped} skipped`);
  return parts.join(' · ');
}

function renderSide() {
  const done = S.setupDone;
  $('#roster-label').hidden = !done;
  $('#add-row').hidden = !done;
  $('#side-nav').hidden = !done;
  for (const b of document.querySelectorAll('#side-nav button')) if (b.dataset.view === 'pc') b.hidden = !S.pc?.windows;
  const lastTrade = done ? S.history[0] : null;
  $('#me-preview').textContent = !done ? 'Setting up…' : busy ? 'Working…' : lastTrade ? `${lastTrade.side === 'buy' ? 'Copied buy' : 'Sold'} ${tokenLabel(lastTrade)}` : S.wallets.length ? 'Watching for trades' : 'Ready';
  $('#me-time').textContent = lastTrade ? fmt.ago(Date.now() - lastTrade.t) : '';
  if (!done) return fill($('#roster'));
  fill(
    $('#roster'),
    S.wallets.map((w) =>
      h(
        'button',
        {
          type: 'button',
          class: 'row',
          title: w.address,
          onclick: () => {
            $('#side').classList.remove('open');
            if (S.ai.on) {
              setTab('chat');
              sendChat(`How is ${w.name} doing?`);
            } else openPanel('wallets');
          },
        },
        initials(w.name),
        h('span', { class: 'row-text' }, h('span', { class: 'row-name' }, h('b', {}, w.name), scoreBadge(w.score)), h('span', { class: 'preview' }, w.last ? `${w.last.side === 'buy' ? 'bought' : 'sold'} ${tokenLabel(w.last)}${w.last.side === 'sell' && w.last.pnlSol != null ? ` (${fmt.signed(w.last.pnlSol)})` : ''}` : w.fomo ? 'Fomo trader · no trades yet' : 'no trades yet')),
        h('time', {}, w.last ? fmt.ago(Date.now() - w.last.t) : ''),
      ),
    ),
  );
}

function transcriptSignature() {
  const openMints = S.setupDone ? [...S.positions.live, ...S.positions.practice].map((p) => p.mint).join(',') : '';
  return JSON.stringify([S.setupDone, S.setupDone ? null : S.setup, S.starting, S.error, S.safeStop ?? null, S.lockRefused ?? null, S.recovery ?? null, recoveryList, chatSeq, chat.length, busy, S.ai?.on, showAiCard, aiProvider, setupErr, setupBusy, openMints, S.wallets?.map((w) => w.name).join(','), botState(), Math.floor(Date.now() / 60000)]);
}

function renderTranscript(scroll = false, force = false) {
  if (!S) return;
  const box = $('#transcript');
  const inner = $('#inner');
  // L21 (option A): nothing is built while the chat is off screen; the hidden copy is emptied, and
  // the next time it is shown it is drawn in full (lastSig reset).
  if (!chatShown({ setupDone: S.setupDone, tab })) {
    if (inner.firstChild) fill(inner);
    lastSig = null;
    return;
  }
  const sig = transcriptSignature();
  if (!force && sig === lastSig) return;
  const typing = inner.contains(document.activeElement) && document.activeElement.dataset.keep;
  if (!force && typing) return;
  lastSig = sig;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  let nodes;
  if (!S.setupDone) nodes = setupNodes();
  else {
    nodes = [];
    if (!chat.length) {
      const n = S.wallets.length;
      nodes.push(hello('What should we trade today?', n ? `I'm watching ${n} wallet${n === 1 ? '' : 's'} in ${S.mode === 'live' ? 'LIVE' : 'practice'} mode. New trades show up here as they happen.` : 'Copy a wallet to get started: paste its address below, or tap "＋ Copy a wallet" on the left. New trades show up here as they happen.'));
    }
    for (const it of chat) nodes.push(renderItem(it));
    if (!S.ai.on && showAiCard) nodes.push(aiSetupCard());
    if (busy) nodes.push(botWorking('Working on it…'));
  }
  fill(inner, nodes);
  if (scroll || nearBottom) box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const input = $('#input');
  let placeholder = 'Message Alex Bot…';
  let enabled = true;
  let chips = [];
  let hint = '';
  if (!S.setupDone && (S.safeStop || S.lockRefused)) {
    // W3: setup is closed here (the server refuses it too); the box is shown but disabled.
    placeholder = 'Setup is not available now';
    enabled = false;
    hint = S.safeStop ? 'Recovery first: choose a backup above (or restore one by hand).' : 'Close the other copy of Alex Bot first.';
  } else if (!S.setupDone) {
    const step = setupStep().key;
    placeholder = { token: 'Paste your Telegram bot token here…', owner: 'Send "hi" to your bot in Telegram…', helius: 'Paste your Helius API key here…', jupiter: 'Paste your Jupiter API key here…', finish: 'Press "Start Alex Bot" above' }[step];
    enabled = ['token', 'helius', 'jupiter'].includes(step) && !setupBusy;
    hint = 'Your keys stay on this PC.';
  } else if (addMode) {
    placeholder = 'Paste the wallet address, then a name (optional)…';
    hint = 'Example: 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU whale';
  } else if (S.ai.on) {
    chips = ['How am I doing?', 'Is my team working?', 'How was today?', 'Which wallet is best?', 'What do I hold?', 'Is this wallet good? '];
    hint = `Talking to ${S.ai.label}. I never sell or use real money without your tap.`;
  } else {
    chips = ['📊 Positions', '💰 Results', '🧠 Turn on chat', '＋ Copy a wallet'];
    hint = 'Paste a wallet address to copy it.';
  }
  input.placeholder = placeholder;
  input.disabled = !enabled || busy;
  $('#send').disabled = !enabled || busy;
  $('#hint').textContent = hint;
  const chipsBox = $('#chips');
  const want = chips.join('|');
  if (chipsBox.dataset.want !== want) {
    chipsBox.dataset.want = want;
    fill(
      chipsBox,
      chips.map((c) =>
        h('button', {
          type: 'button',
          class: 'chip',
          onclick: () => {
            if (c === '📊 Positions') return openPanel('positions');
            if (c === '💰 Results') return openPanel('results');
            if (c === '🧠 Turn on chat') return ((showAiCard = true), renderTranscript(true, true));
            if (c === '＋ Copy a wallet') return startAdd();
            if (c.endsWith(' ')) {
              input.value = c;
              return input.focus();
            }
            sendChat(c);
          },
        }, c),
      ),
    );
  }
}

function startAdd() {
  if (tab !== 'chat') setTab('chat');
  addMode = true;
  $('#side').classList.remove('open');
  renderComposer();
  $('#input').focus();
}

/** R1.3: a read-only banner on the overview: the safety lock, any wallet-identity hold, its checks, blocked sales. */
function renderSafety() {
  const ov = document.querySelector('#overview');
  if (!ov) return;
  let el = document.querySelector('#safety-banner');
  const sf = S.safety;
  if (!sf?.liveLock) return el?.remove();
  if (!el) {
    el = h('div', { id: 'safety-banner', class: 'glass', style: 'padding:10px 14px;margin-bottom:12px' });
    ov.prepend(el);
  }
  const checks = Object.values(sf.hold?.checks ?? {});
  const count = (r) => checks.filter((c) => c.result === r).length;
  fill(
    el,
    h('div', {}, `🔒 ${sf.banner}`),
    sf.hold ? h('div', { class: 'sub' }, `⛔ Wallet check: ${sf.hold.text}. Live positions are kept exactly as saved.`) : null,
    sf.hold && checks.length ? h('div', { class: 'sub' }, `Checks of the live buys: ${count('mismatch')} by another wallet, ${count('consistent-unproven')} signed by this wallet (not proven), ${count('unavailable')} not found yet, ${count('ambiguous')} unclear. A check never lifts the hold.`) : null,
    sf.hold?.candidates?.wallets?.length ? h('div', { class: 'sub' }, `Likely original wallet${sf.hold.candidates.certain ? '' : ' (one of)'}: ${sf.hold.candidates.wallets.join(', ')}`) : null,
    sf.blockedExits?.total ? h('div', { class: 'sub' }, `Live sales not made (safety lock): ${sf.blockedExits.total}. ${sf.muted?.length ? `Alerts muted for ${sf.muted.length} position(s).` : ''}`) : null,
    sf.quarantine ? h('div', { class: 'sub' }, `Damaged live entries set aside: ${sf.quarantine.reduce((a, q) => a + q.entries, 0)}. The exact original is kept in data/${sf.quarantine.at(-1).file}.`) : null,
    // R2/R3: saving problems, a stop of all trading, a restored state waiting for review.
    S.storage?.saveFail ? h('div', { class: 'sub' }, `⚠️ Saving to disk is failing (${S.storage.saveFail.error}). No new buys until it works again; sells and exits continue.`) : null,
    S.storage?.tradingStop && !S.storage?.recoveryReview ? h('div', { class: 'sub' }, `⛔ All trading is stopped: ${S.storage.tradingStop}.`) : null,
    S.storage?.recoveryReview ? h('div', { class: 'sub' }, `♻️ Restored from ${S.storage.recoveryReview.restoredFrom}. All trading is stopped until you review: positions are not managed meanwhile. `, btn('Review restored positions', 'primary sm', (e) => reviewUi(e.target))) : null,
  );
}

// v4.9.0: while the setting "Keep the screen on" is on, this window holds a screen wake lock (a browser
// standard; no extra program), so Windows does not put the PC to sleep and stop the bot. The browser
// holds it only while this window can be seen: minimized or covered, the PC may sleep again.
const wake = { lock: null, state: 'off', busy: false };
async function syncWakeLock() {
  const want = !!S?.rug?.keepAwake?.wanted;
  if (wake.busy) return;
  wake.busy = true;
  try {
    if (!navigator.wakeLock) wake.state = 'unsupported';
    else if (!want) {
      const l = wake.lock;
      wake.lock = null;
      if (l && !l.released) await l.release().catch(() => {});
      wake.state = 'off';
    } else if (wake.lock && !wake.lock.released) wake.state = 'on';
    else if (document.visibilityState !== 'visible') wake.state = 'hidden';
    else {
      try {
        const l = await navigator.wakeLock.request('screen');
        wake.lock = l;
        wake.state = 'on';
        l.addEventListener('release', () => {
          if (wake.lock === l) wake.lock = null;
          wake.state = document.visibilityState === 'visible' ? 'off' : 'hidden';
          renderRugShield();
        });
      } catch {
        wake.state = 'refused';
      }
    }
  } finally {
    wake.busy = false;
  }
}
document.addEventListener('visibilitychange', () => syncWakeLock().then(renderRugShield, () => {}));

/** v4.9.0: the Rug shield card on the Overview: what is on, what it blocked today, who is paused, screen kept on. */
function renderRugShield() {
  const ov = document.querySelector('#overview');
  if (!ov || !S?.rug) return;
  let el = document.querySelector('#rug-banner');
  if (!el) {
    el = h('div', { id: 'rug-banner', class: 'glass rug-banner' });
    const safety = document.querySelector('#safety-banner');
    if (safety) safety.after(el);
    else ov.prepend(el);
  }
  const r = S.rug;
  const c = r.checks;
  const on = [];
  if (c.wash) on.push(`wash trades over ${c.wash}%`);
  if (c.topUp) on.push(`top-ups over ${c.topUp}×`);
  if (c.insiderBag) on.push(`insider bags over ${c.insiderBag}% of supply`);
  if (c.minPool) on.push(`pools under ${c.minPool} SOL`);
  if (c.poolShare) on.push(`over ${c.poolShare}% of a pool`);
  if (c.rugcheck) on.push('RugCheck danger');
  const limits = [];
  if (c.traderMaxOpen) limits.push(`${c.traderMaxOpen} coins`);
  if (c.traderMaxSol) limits.push(`${c.traderMaxSol} SOL`);
  const kinds = { wash: 'wash trade', bag: 'top-up/bag', pool: 'thin pool', rugcheck: 'RugCheck', exposure: 'per-trader limit', review: 'unreadable' };
  const blocked = Object.entries(r.blockedToday ?? {}).map(([k, n]) => `${n}× ${kinds[k] ?? k}`).join(', ');
  const awake = { on: '☕ screen kept on while this window is open', hidden: '⚠️ window minimized or covered: the PC may sleep', refused: '⚠️ the browser refused to keep the screen on', unsupported: '💤 this window cannot keep the screen on', off: '💤 the PC may sleep (keep screen on is off)' }[wake.state] ?? '';
  const gap = r.sleepGap ? ` · last sleep: ${Math.round(r.sleepGap.ms / 60000)} min, until ${new Date(r.sleepGap.to).toLocaleTimeString()}` : '';
  const sig = JSON.stringify([r, S.mode, wake.state]);
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  fill(
    el,
    h('div', { class: 'rug-head' }, h('b', {}, `🧯 Rug shield ${r.on ? 'ON' : 'OFF'}`), h('span', { class: 'faint' }, ` · ${awake}${gap}`), btn('Settings', 'ghost sm', () => openPanel('settings'))),
    h('div', { class: 'sub' }, r.on ? `Skips: ${on.length ? on.join(' · ') : 'no buy checks on'}` : 'The buy checks are off.', limits.length ? ` · per trader at most ${limits.join(' / ')}` : '', c.crashExit ? ` · crash exit at −${c.crashExit}%` : '', c.pauseAfterLoss ? ` · pause a trader after a −${c.pauseAfterLoss}% coin${c.sellOthers ? ' and sell its other coins' : ''}` : ''),
    h('div', { class: 'sub' }, r.blockedTotal ? `Blocked today: ${blocked}` : 'Blocked today: nothing yet'),
    r.paused?.length ? h('div', { class: 'sub neg' }, `Paused for a rug: ${r.paused.map((p) => `${p.name}${p.why ? ` (${p.why})` : ''}`).join(' · ')}. Turn one back on in Wallets.`) : null,
    r.firstEntry?.length ? h('div', { class: 'sub' }, `🥇 First-entry rule (wash and top-up checks not used for them): ${r.firstEntry.map((f) => `${f.name} ${f.wins}/${f.cap} wins${f.stopped ? ', stopped: type /resume ' + f.name : ''}`).join(' · ')}`) : null,
    r.sleepGap ? h('div', { class: 'sub' }, 'Sure fix for sleep: Windows Settings → System → Power → "When plugged in, put my device to sleep after": Never.') : null,
  );
}

function renderAll() {
  renderHead();
  renderSafety();
  renderRugShield();
  syncWakeLock().then(renderRugShield, () => {});
  renderTopStatus();
  renderSide();
  renderSideExtras();
  renderTabs();
  renderTicker();
  if (tab === 'chat' || !S.setupDone) {
    renderTranscript();
    renderComposer();
  } else renderOverview();
  renderPanel();
  showBoot();
}

async function quitApp() {
  const ok = await modal({ title: 'Quit Alex Bot?', body: [para("I'll stop completely: no copied trades and no Telegram alerts until you start me again with the Alex Bot icon."), para(h('span', { class: 'sub' }, 'Tip: you can just close this window instead. I keep trading as long as the black Alex Bot window stays open.'))], confirmText: 'Quit', danger: true });
  if (!ok) return;
  await api('/api/quit', {}).catch(() => {});
  quitting = true;
  fill(document.body, h('div', { class: 'hello', style: 'min-height:90vh;justify-content:center' }, h('h1', {}, 'Alex Bot has stopped'), h('p', {}, 'You can close this window. Start me again with the Alex Bot icon on your desktop.')));
}

// ===================================================================== main loop

async function refresh() {
  if (quitting) return;
  try {
    S = await api('/api/state');
  } catch {
    $('#presence').textContent = "Can't reach the bot. Is the black Alex Bot window still open?";
    fill($('#top-status'), h('span', { class: 'st off' }, h('i'), "Can't reach the bot. Is the black Alex Bot window still open?"));
    delete sigs.top;
    return;
  }
  if (S.setupDone) {
    const newest = S.history.reduce((m, x) => Math.max(m, x.t), 0);
    if (!lastSeen) lastSeen = newest;
    const fresh = S.history.filter((x) => x.t > lastSeen).sort((a, b) => a.t - b.t);
    if (fresh.length) {
      for (const tr of fresh) {
        chatSeq += addToChat(chat, { t: Date.now(), type: 'trade', trade: tr });
        if (tr.mode === S.mode) {
          notifyTrade(tr);
          tradeAlert(tr);
        }
      }
      lastSeen = newest;
      lastTradeAt = Date.now();
      save();
    }
    // Buys the bot skipped on purpose show up as a short line, with the reason.
    const skips = S.skips ?? [];
    const newestSkip = skips.reduce((m, x) => Math.max(m, x.t), 0);
    if (!lastSkipSeen) lastSkipSeen = newestSkip || 1;
    const freshSkips = skips.filter((x) => x.t > lastSkipSeen).sort((a, b) => a.t - b.t);
    if (freshSkips.length) {
      for (const k of freshSkips) chatSeq += addToChat(chat, { t: Date.now(), type: 'event', skip: true, text: `⏭ Skipped ${walletName(k.source) ?? fmt.short(k.source)}'s buy of ${tokenLabel(k)}: ${k.reason}` });
      // Display only: the chat keeps the newest 50 of these lines; the bot's records and counts are untouched.
      if (capSkipLines(chat)) chatSeq++;
      lastSkipSeen = newestSkip;
      save();
    }
    // v4.9.5: the bot's own notices (a wallet stopped by the first-entry rule's win cap), each once.
    const freshNotices = (S.notices ?? []).filter((x) => x.t > lastNoticeSeen).sort((a, b) => a.t - b.t);
    if (freshNotices.length) {
      for (const x of freshNotices) chatSeq += addToChat(chat, { t: Date.now(), type: 'event', text: x.text });
      lastNoticeSeen = freshNotices.at(-1).t;
      save();
    }
    if (firstDash) firstDash = false;
  }
  renderAll();
}

async function refreshValues() {
  if (S?.setupDone && (S.positions.live.length || S.positions.practice.length)) {
    await api('/api/positions/values', {}).catch(() => {});
    await refresh();
  }
}

$('#composer').addEventListener('submit', onSubmit);
$('#add-row').addEventListener('click', startAdd);
$('#me-row').addEventListener('click', () => {
  setTab('chat');
  $('#input').focus();
});
for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => setTab(b.dataset.tab));
for (const b of document.querySelectorAll('#tabs [data-panel]')) b.addEventListener('click', () => (panelView === b.dataset.panel ? ((panelView = null), renderPanel()) : openPanel(b.dataset.panel)));
window.addEventListener('resize', () => renderOverview(false));
$('#panel-close').addEventListener('click', () => {
  panelView = null;
  renderPanel();
});
$('#side-toggle').addEventListener('click', () => $('#side').classList.toggle('open'));
for (const b of document.querySelectorAll('#side-nav button[data-view]')) b.addEventListener('click', () => openPanel(b.dataset.view));
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && addMode) {
    addMode = false;
    renderComposer();
  }
});

refresh()
  .then(() => {
    // A "Sell all" sent before this page was (re)loaded: show what became of it.
    for (const m of SELL_MODES) if (loadEntry(sellStore(), m)) followSellAll(m);
  })
  .then(refreshValues);
setInterval(refresh, 2500);
setInterval(refreshValues, 30_000);
