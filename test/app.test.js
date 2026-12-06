// The Windows-style app: setup screen, dashboard API, its security, and the PC extras.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { updateEnvFile } from '../src/envfile.js';
import { findEdge } from '../src/open.js';
import * as b58 from '../src/base58.js';
import { ROOT } from '../src/config.js';
import { waitFor, tmpDir, quietLog, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {}
        resolve({ status: res.statusCode, json, text: data, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function client(base) {
  const call = async (p, body) => {
    const r = await request(base + p.slice(1), { method: body ? 'POST' : 'GET', body, headers: { 'X-Alex-Bot': '1' } });
    if (r.status !== 200) {
      const e = new Error(r.json?.error ?? `HTTP ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return r.json;
  };
  return { get: (p) => call(p), post: (p, body = {}) => call(p, body) };
}

function makeRoot() {
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  return root;
}

test('setup screen → bot running → dashboard actions → restart keeps everything', async () => {
  const world = await createFakeWorld({ token: TOKEN });
  const root = makeRoot();
  const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL };
  const rpcUrlForKey = (key) => `http://${world.base}/rpc?api-key=${key}`;
  let app = await createApp({ rootDir: root, port: 0, env, log: quietLog, rpcUrlForKey, isWindows: false });
  let api = client(app.url);
  try {
    // ---- security: other websites / missing header / wrong Host are refused
    assert.equal((await request(`${app.url}api/state`)).status, 403);
    assert.equal((await request(`${app.url}api/state`, { headers: { 'X-Alex-Bot': '1', Host: 'evil.example:80' } })).status, 403);
    assert.equal((await request(`${app.url}api/setup/telegram`, { method: 'POST', body: { token: TOKEN }, headers: { 'content-type': 'text/plain' } })).status, 403);
    const page = await request(app.url);
    assert.equal(page.status, 200);
    assert.match(page.text, /id="composer"/);
    assert.match(page.headers['content-security-policy'], /default-src 'self'/);
    assert.equal((await request(`${app.url}app.js`)).status, 200);
    assert.equal((await request(`${app.url}../package.json`)).status, 404);

    // ---- step 1: Telegram token
    let st = await api.get('/api/state');
    assert.equal(st.setupDone, false);
    assert.equal(st.setup.telegram.ok, false);
    await assert.rejects(api.post('/api/setup/telegram', { token: 'hello' }), /doesn't look like a bot token/);
    await assert.rejects(api.post('/api/setup/telegram', { token: '123456789:AAHwrongwrongwrongwrongwrong' }), /token is wrong/);
    assert.equal((await api.post('/api/setup/telegram', { token: TOKEN })).username, 'alex_test_bot');
    await assert.rejects(api.post('/api/setup/finish'), /Finish all the steps/);

    // ---- step 2: user sends "hi" to the bot; the screen shows who it was
    world.say('hi', 4242, { first_name: 'Alex', username: 'alexg' });
    st = await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.setup.candidate ? s : null;
    }, { what: 'candidate' });
    assert.deepEqual(st.setup.candidate, { id: '4242', name: 'Alex', username: 'alexg' });
    // The bot shows the candidate first and sends "Got it!" right after; wait (at most 5 s) for the
    // message instead of checking at the same instant. Still fails if it never arrives.
    await waitFor(() => world.sent.some((m) => /Got it!/.test(m.text) && m.chatId === 4242), { what: 'bot answers the user in Telegram', timeoutMs: 5000 });
    await assert.rejects(api.post('/api/setup/owner', { id: '999' }), /Send a message to your bot first/);
    await api.post('/api/setup/owner', { id: '4242' });

    // ---- step 3 + 4: Helius and Jupiter keys
    await assert.rejects(api.post('/api/setup/helius', { key: 'BAD-key-1234567' }), /key is wrong/);
    await api.post('/api/setup/helius', { key: 'good-helius-key-123' });
    await assert.rejects(api.post('/api/setup/jupiter', { key: 'BAD' }), /key is wrong/);
    assert.equal((await api.post('/api/setup/jupiter', { key: 'jup-key-1' })).solPrice, 200);
    st = await api.get('/api/state');
    assert.equal(st.setup.ready, true);
    assert.ok(!JSON.stringify(st).includes('good-helius-key-123'), 'keys are never sent back to the page');

    // ---- finish: .env written, bot starts
    await api.post('/api/setup/finish');
    const envText = fs.readFileSync(path.join(root, '.env'), 'utf8');
    assert.match(envText, new RegExp(`^TELEGRAM_BOT_TOKEN=${TOKEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(envText, /^TELEGRAM_OWNER_ID=4242$/m);
    assert.match(envText, /^HELIUS_API_KEY=good-helius-key-123$/m);
    assert.match(envText, /^JUPITER_API_KEY=jup-key-1$/m);
    assert.match(envText, /^BUY_SOL=0\.1 /m, 'the rest of the template is kept');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, '.env')).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(path.join(root, 'bot-wallet.json')));
    st = await api.get('/api/state');
    assert.equal(st.setupDone, true);
    assert.equal(st.mode, 'practice');
    await waitFor(() => world.lastSent(/Bot started/), { what: 'bot started in Telegram' });

    // ---- dashboard actions
    await assert.rejects(api.post('/api/wallets/add', { address: 'nope' }), /doesn't look like/);
    await assert.rejects(api.post('/api/wallets/add', { address: st.wallet.address }), /bot's own wallet/);
    const A = randomAddress();
    await api.post('/api/wallets/add', { address: A, name: 'fomo king' });
    await api.post('/api/wallets/add', { address: randomAddress() });
    st = await api.get('/api/state');
    assert.deepEqual(st.wallets.map((w) => w.name), ['fomo king', 'wallet2']);
    await assert.rejects(api.post('/api/wallets/add', { address: randomAddress(), name: 'FOMO KING' }), /already used/);
    await assert.rejects(api.post('/api/wallets/size', { address: A, sol: -3 }), /between/);
    assert.equal((await api.post('/api/wallets/size', { address: A, sol: '0.3' })).buySol, 0.3);
    st = await api.get('/api/state');
    assert.equal(st.wallets.find((w) => w.name === 'fomo king').buySol, 0.3);
    assert.equal(st.wallets.find((w) => w.name === 'wallet2').buySol, null);
    assert.equal((await api.post('/api/wallets/size', { address: A, sol: 0 })).buySol, null);
    await api.post('/api/wallets/remove', { address: A });

    await assert.rejects(api.post('/api/settings', { values: { buy: '-1' } }), /between/);
    // The protections are on by default (no chasing over +15%, scam filter), trailing stop off.
    st = await api.get('/api/state');
    assert.equal(st.settings.find((s) => s.name === 'chase').value, 15);
    assert.equal(st.settings.find((s) => s.name === 'safety').value, 1);
    assert.equal(st.settings.find((s) => s.name === 'trail').value, 0);
    assert.deepEqual(st.skips, []);
    await assert.rejects(api.post('/api/settings', { values: { safety: '2' } }), /between 0 and 1/);
    await api.post('/api/settings', { values: { buy: '0.2', maxpos: '3', sl: '40', trail: '30' } });
    st = await api.get('/api/state');
    assert.equal(st.settings.find((s) => s.name === 'buy').value, 0.2);
    assert.equal(st.settings.find((s) => s.name === 'sl').value, 40);
    assert.equal(st.settings.find((s) => s.name === 'trail').value, 30);

    await api.post('/api/pause', { paused: true });
    assert.equal((await api.get('/api/state')).paused, true);

    await assert.rejects(api.post('/api/mode', { mode: 'live' }), /confirm/);
    // R1.3 requirement change (approved): the safety lock refuses live mode until R4. It used to ask for
    // money ("Send at least"), then, confirmed with enough SOL, ask for live once. Now both are refused.
    await assert.rejects(api.post('/api/mode', { mode: 'live', confirm: true }), /Live mode stays off while the safety lock is active\. Nothing was changed\./);
    world.lamports = 2_000_000_000;
    const trader = app.ctx.bot.trader;
    const modeRequests = [];
    const realSetMode = trader.setMode;
    trader.setMode = (m) => (modeRequests.push(m), m === 'live' ? undefined : realSetMode.call(trader, m));
    await assert.rejects(api.post('/api/mode', { mode: 'live', confirm: true }), /Live mode stays off while the safety lock is active/);
    assert.deepEqual(modeRequests, [], 'confirmed with enough SOL: still no switch asked for');
    const afterLive = await api.get('/api/state');
    assert.equal(afterLive.mode, 'practice', 'and the bot itself never left practice');
    // R1.2: read-only startup-notice status: delivered only when Telegram confirmed it; no secrets.
    assert.deepEqual(Object.keys(afterLive.startupNotice).sort(), ['deliveredAt', 'droppedAt', 'pending', 'queuedAt', 'quietRestarts']);
    assert.equal(afterLive.startupNotice.pending, false);
    assert.ok(afterLive.startupNotice.deliveredAt >= afterLive.startupNotice.queuedAt);
    assert.doesNotMatch(JSON.stringify(afterLive.startupNotice), /key|secret|token/i);
    await api.post('/api/mode', { mode: 'practice' });
    assert.deepEqual(modeRequests, ['practice']);
    trader.setMode = realSetMode;

    await assert.rejects(api.post('/api/wallet/key', {}), /confirm/);
    const { privateKey, address } = await api.post('/api/wallet/key', { confirm: true });
    assert.equal(b58.decode(privateKey).length, 64);
    assert.equal(b58.encode(b58.decode(privateKey).slice(32)), address);

    // Every icon the page and manifest point at is served (they carry ?v=gold so Edge and Windows
    // drop the old red icon they kept), and it is the gold one.
    const html = (await request(app.url)).text;
    const manifest = JSON.parse((await request(`${app.url}manifest.json`)).text);
    const iconUrls = [...html.matchAll(/(?:href|src)="(\/icon[^"]*)"/g)].map((m) => m[1]).concat(manifest.icons.map((i) => i.src));
    assert.ok(iconUrls.length >= 5 && iconUrls.every((u) => u.includes('?v=gold')), iconUrls.join(' '));
    for (const u of new Set(iconUrls)) {
      const r = await request(`${app.url}${u.slice(1)}`);
      assert.equal(r.status, 200, u);
      assert.match(r.headers['content-type'], /image\//, u);
    }
    assert.match((await request(`${app.url}icon.svg?v=gold`)).text, /#ffd44d/i, 'the gold logo');
    // The running version is visible, so an update can be confirmed on screen.
    assert.equal((await api.get('/api/state')).version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    assert.equal((await request(`${app.url}api/pc/desktop-icon`, { method: 'POST', body: {}, headers: { 'X-Alex-Bot': '1' } })).status, 404, 'no PC-changing endpoints exist');
    await assert.rejects(api.post('/api/sell', { mode: 'practice', mint: randomAddress() }), /already closed/);

    // ---- restart: starts straight into the dashboard, nothing lost
    await app.stop();
    app = await createApp({ rootDir: root, port: 0, env, log: quietLog, rpcUrlForKey });
    api = client(app.url);
    st = await api.get('/api/state');
    assert.equal(st.setupDone, true);
    assert.deepEqual(st.wallets.map((w) => w.name), ['wallet2']);
    assert.equal(st.paused, true);
    assert.equal(st.settings.find((s) => s.name === 'buy').value, 0.2);
    assert.equal(typeof st.pc.windows, 'boolean');
  } finally {
    await app.stop();
    world.close();
  }
});

test('a second copy of the app on the same port is detected', async () => {
  const root = makeRoot();
  const env = { TELEGRAM_API_BASE: 'http://127.0.0.1:9/tg' };
  const a = await createApp({ rootDir: root, port: 0, env, log: quietLog, isWindows: false });
  const port = Number(new URL(a.url).port);
  try {
    await assert.rejects(createApp({ rootDir: root, port, env, log: quietLog, isWindows: false }), (e) => e.code === 'EADDRINUSE');
  } finally {
    await a.stop();
  }
});

test('.env writer keeps comments, line endings and other values', () => {
  const dir = tmpDir();
  const tpl = path.join(dir, 'tpl');
  fs.writeFileSync(tpl, '# hello\r\nTELEGRAM_BOT_TOKEN=\r\nBUY_SOL=0.1   # comment\r\n');
  const file = path.join(dir, '.env');
  updateEnvFile(file, tpl, { TELEGRAM_BOT_TOKEN: '1:$&abc', NEW_KEY: 'x' });
  assert.equal(fs.readFileSync(file, 'utf8'), '# hello\r\nTELEGRAM_BOT_TOKEN=1:$&abc\r\nBUY_SOL=0.1   # comment\r\nNEW_KEY=x\r\n');
  updateEnvFile(file, tpl, { NEW_KEY: 'y' });
  assert.match(fs.readFileSync(file, 'utf8'), /NEW_KEY=y\r\n$/);
  assert.throws(() => updateEnvFile(file, tpl, { A: 'x\ny' }), /line breaks/);
});

test('chat like Grok: add an AI key in the app, chat in the app and in Telegram, sell from a chat button, quit', async () => {
  const { fakeAiServer } = await import('./fakeai.js');
  const world = await createFakeWorld({ token: TOKEN });
  const ai = await fakeAiServer();
  const root = makeRoot();
  fs.writeFileSync(path.join(root, '.env'), `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_OWNER_ID=4242\nHELIUS_API_KEY=x\n`);
  const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL, AI_BASE_URL: ai.url };
  let quit = 0;
  const app = await createApp({ rootDir: root, port: 0, env, log: quietLog, isWindows: false, onQuit: () => quit++ });
  const api = client(app.url);
  try {
    const ping = await api.get('/api/ping');
    assert.equal(ping.app, 'alex-bot');
    assert.equal(ping.root, root);
    let st = await api.get('/api/state');
    assert.equal(st.setupDone, true);
    assert.equal(st.ai.on, false);
    assert.deepEqual(Object.keys(st.ai.providers), ['claude', 'grok']);

    // Without a key, Telegram free text explains how to turn chat on.
    await waitFor(() => world.lastSent(/Bot started/), { what: 'bot started' });
    world.say('how am I doing?');
    await waitFor(() => world.lastSent(/add an AI key/), { what: 'chat-off hint' });

    // Add a key: wrong one is refused, right one turns chat on and is saved.
    await assert.rejects(api.post('/api/ai/setup', { provider: 'claude', key: ai.badKey }), /rejected the API key/);
    await assert.rejects(api.post('/api/ai/setup', { provider: 'claude', key: 'short' }), /whole API key/);
    await api.post('/api/ai/setup', { provider: 'claude', key: 'sk-ant-good-key-1234567890' });
    st = await api.get('/api/state');
    assert.equal(st.ai.on, true);
    assert.equal(st.ai.label, 'Claude (Anthropic)');
    assert.match(fs.readFileSync(path.join(root, '.env'), 'utf8'), /^AI_API_KEY=sk-ant-good-key-1234567890$/m);
    assert.ok(!JSON.stringify(st).includes('sk-ant-good-key'), 'the key is never sent to the page');

    // Chat in the app.
    ai.script.push(() => ({ content: [{ type: 'tool_use', id: 't1', name: 'get_overview', input: {} }], stop_reason: 'tool_use' }), () => ({ content: [{ type: 'text', text: 'Practice mode, no wallets yet.' }], stop_reason: 'end_turn' }));
    const r = await api.post('/api/ai/chat', { text: 'status?' });
    assert.equal(r.text, 'Practice mode, no wallets yet.');

    // Step 1 in the app: a change the AI asks for is an Approve button; "No" changes nothing, "Approve"
    // makes exactly that change once, and an unknown (or restarted) approval changes nothing.
    const askChange = async () => {
      ai.script.push(() => ({ content: [{ type: 'tool_use', id: 'c1', name: 'change_setting', input: { setting: 'chase', value: 30 } }], stop_reason: 'tool_use' }), () => ({ content: [{ type: 'text', text: 'Tap Approve.' }], stop_reason: 'end_turn' }));
      const c = await api.post('/api/ai/chat', { text: 'set chase to 30' });
      assert.deepEqual(c.actions.map((a) => [a.kind, a.label]), [['approve', 'Change "No chasing: max % above their price" to 30']]);
      return c.actions[0].id;
    };
    const chaseBefore = app.ctx.bot.trader.settings().maxChasePct;
    const noId = await askChange();
    assert.equal(app.ctx.bot.trader.settings().maxChasePct, chaseBefore, 'unchanged before any tap');
    assert.equal((await api.post('/api/ai/approve', { id: noId, approve: false })).message, 'OK, nothing was changed.');
    await assert.rejects(api.post('/api/ai/approve', { id: noId, approve: true }), /said no/);
    assert.equal(app.ctx.bot.trader.settings().maxChasePct, chaseBefore);
    const yesId = await askChange();
    assert.equal((await api.post('/api/ai/approve', { id: yesId, approve: true })).message, 'Done: Change "No chasing: max % above their price" to 30.');
    assert.equal(app.ctx.bot.trader.settings().maxChasePct, 30);
    await assert.rejects(api.post('/api/ai/approve', { id: yesId, approve: true }), /already used/);
    assert.equal((await api.post('/api/ai/approve', { id: yesId, approve: false })).message, 'This change was already approved and made.', '"No" after the change says so truthfully');
    await assert.rejects(api.post('/api/ai/approve', { id: 'made-up-id', approve: true }), /unknown or was cancelled by a restart/);

    // "Are my bots running?" — the AI can look at the real team (wired through startBot).
    let teamResult = null;
    ai.script.push(
      () => ({ content: [{ type: 'tool_use', id: 'tt', name: 'get_team', input: {} }], stop_reason: 'tool_use' }),
      (body) => {
        const last = body.messages.at(-1).content.find((b) => b.type === 'tool_result');
        teamResult = JSON.parse(typeof last.content === 'string' ? last.content : last.content[0].text);
        return { content: [{ type: 'text', text: 'Your team is working.' }], stop_reason: 'end_turn' };
      },
    );
    const tr = await api.post('/api/ai/chat', { text: 'are my bots running?' });
    assert.equal(tr.text, 'Your team is working.');
    assert.equal(teamResult.total, 9, 'the AI saw all 9 workers');
    assert.ok(teamResult.workers.some((w) => w.name === 'AI assistant' && w.light === 'ok'));

    // Chat in Telegram: the bot can add a wallet, and a prepared sell comes back as a button.
    const W = randomAddress();
    ai.script.push(() => ({ content: [{ type: 'tool_use', id: 't2', name: 'add_wallet', input: { address: W, name: 'whale' } }], stop_reason: 'tool_use' }), () => ({ content: [{ type: 'text', text: 'Now copying whale <3' }], stop_reason: 'end_turn' }));
    world.say(`please copy ${W} and call it whale`);
    const reply = await waitFor(() => world.lastSent(/Now copying whale/), { what: 'telegram AI reply' });
    assert.match(reply.text, /&lt;3/, 'AI text is escaped for Telegram');
    // Step 1 (approved requirement change: the AI no longer acts without your tap). The AI's add is an
    // Approve button bound to exactly this change; the wallet is copied only after the tap.
    assert.equal(app.ctx.bot.trader.state.wallets[W], undefined, 'not copied before the tap');
    assert.match(reply.text, new RegExp(`#1 waiting for your approval \\(expires in 10 minutes\\): Start copying whale \\(${W}\\)`));
    // The button carries only a number, so it can never show a cut-off value (the full change is in the text).
    assert.deepEqual(world.buttons(reply).map((b) => b.text), ['✅ Approve #1', '✖ No #1']);
    const approve = world.buttons(reply).find((b) => b.text === '✅ Approve #1');
    assert.match(approve.callback_data, /^ap!:[\w-]{12}$/);
    world.tap(approve.callback_data, reply.id);
    await waitFor(() => world.lastSent(/Done: Start copying whale/), { what: 'approval done' });
    assert.ok(app.ctx.bot.trader.state.wallets[W]);
    world.tap(approve.callback_data, reply.id); // the same button again: nothing more happens
    await waitFor(() => world.lastSent(/already used/), { what: 'second tap refused' });

    const bot = app.ctx.bot;
    const MINT = randomAddress();
    bot.trader.book('practice')[MINT] = { mint: MINT, symbol: 'PEPE', decimals: 6, amount: '1000000', costSol: 0.1, realizedSol: 0, source: W, openedAt: Date.now() };
    ai.script.push(() => ({ content: [{ type: 'tool_use', id: 't3', name: 'prepare_sell', input: { token: 'pepe' } }], stop_reason: 'tool_use' }), () => ({ content: [{ type: 'text', text: 'Tap to sell.' }], stop_reason: 'end_turn' }));
    world.say('sell pepe');
    const sellMsg = await waitFor(() => world.lastSent(/Tap to sell/), { what: 'sell offer' });
    const yes = world.buttons(sellMsg).find((b) => /Sell \$PEPE/.test(b.text));
    // Stage C: a one-time confirmation bound to exactly this coin's address.
    assert.match(yes.callback_data, /^sc!:[\w-]{8}$/);
    assert.deepEqual(bot.trader.state.telegram.confirms[yes.callback_data.slice(4)].coins.map((c) => c.mint), [MINT]);
    assert.match(sellMsg.text, new RegExp(`sells exactly: \\$PEPE \\(<code>${MINT.slice(0, 4)}…${MINT.slice(-4)}</code>\\)`));
    assert.ok(bot.trader.book('practice')[MINT], 'not sold until tapped');
    world.tap(yes.callback_data, sellMsg.id);
    await waitFor(() => !bot.trader.book('practice')[MINT], { what: 'sold after tap' });
    world.tap(yes.callback_data, sellMsg.id); // the same button again
    await waitFor(() => world.lastSent(/already used, so I didn't sell anything/), { what: 'used button refused' });

    // v4.6 screens: a paused wallet comes back with one tap; the report card route answers; the state has
    // the copy cost, each wallet's real buy size, and the price history of open coins.
    bot.trader.state.wallets[W].paused = true;
    let s2 = await api.get('/api/state');
    assert.equal(s2.wallets.find((x) => x.address === W).paused, true);
    assert.equal(s2.wallets.find((x) => x.address === W).size.sol, 0.1);
    assert.ok(s2.dash.copyCost && typeof s2.dash.copyCost.trades === 'number');
    // v4.7: the coin sold above is on the "bot vs trader" list, tagged as sold by you.
    const sold = s2.vs.practice.trips.find((x) => x.mint === MINT);
    assert.equal(sold.tag, 'YOU');
    assert.equal(sold.symbol, 'PEPE');
    assert.equal(sold.traderPct, null);
    assert.equal(s2.vs.practice.sum.coins, 0);
    // Rename from the screen: the new name shows everywhere; an empty name is refused with a message.
    assert.equal((await api.post('/api/wallets/rename', { address: W, name: 'sneaky' })).name, 'sneaky');
    s2 = await api.get('/api/state');
    assert.equal(s2.wallets.find((x) => x.address === W).name, 'sneaky');
    await assert.rejects(api.post('/api/wallets/rename', { address: W, name: '  ' }), /Type a name/);
    await api.post('/api/wallets/resume', { address: W });
    s2 = await api.get('/api/state');
    assert.equal(s2.wallets.find((x) => x.address === W).paused, false);
    const realRun = bot.toolbox.run;
    bot.toolbox.run = async (name, input) => (name === 'check_wallet' ? { trades_found: 0, looked_back_hours: 12, report_card: { grade: '?', verdict: 'No Solana trades in the last 12 hours.', reasons: [] } } : realRun(name, input));
    // The check runs in the background: the first answer may be "running", then the result arrives.
    const first = await api.post('/api/wallets/report', { address: W, fresh: true });
    assert.ok(['running', 'done'].includes(first.status));
    const rep = await api.post('/api/wallets/report', { address: W, wait: 2000 });
    assert.equal(rep.status, 'done');
    assert.equal(rep.card.grade, '?');
    // A slow check never holds the request open: it answers "running" with the seconds so far.
    let release;
    bot.toolbox.run = async (name) => (name === 'check_wallet' ? new Promise((r) => (release = () => r({ trades_found: 0, report_card: { grade: '?', verdict: 'slow', reasons: [] } }))) : null);
    const slow = await api.post('/api/wallets/report', { address: W, fresh: true });
    assert.equal(slow.status, 'running');
    release();
    const slowDone = await api.post('/api/wallets/report', { address: W, wait: 2000 });
    assert.equal(slowDone.card.verdict, 'slow');
    // A failing check reports the error instead of hanging.
    bot.toolbox.run = async () => ({ error: 'Not a valid Solana wallet address' });
    const bad = await api.post('/api/wallets/report', { address: W, fresh: true, wait: 2000 });
    assert.equal(bad.status, 'error');
    bot.toolbox.run = realRun;
    const M2 = randomAddress();
    bot.trader.book('practice')[M2] = { mint: M2, symbol: 'CHART', decimals: 6, amount: '1000000', costSol: 0.1, realizedSol: 0, source: W, openedAt: Date.now(), spark: [1, 1.1, 1.2] };
    s2 = await api.get('/api/state');
    assert.deepEqual(s2.positions.practice.find((p) => p.mint === M2).spark, [1, 1.1, 1.2]);
    delete bot.trader.book('practice')[M2];

    // An AI outage doesn't break the bot.
    ai.close();
    world.say('hello?');
    await waitFor(() => world.lastSent(/couldn't think right now/), { what: 'AI error message' });

    // Turn chat off, then quit.
    await api.post('/api/ai/off');
    assert.equal((await api.get('/api/state')).ai.on, false);
    await api.post('/api/quit');
    await waitFor(() => quit === 1, { what: 'quit' });
  } finally {
    await app.stop();
    world.close();
    ai.close();
  }
});

test('nothing in the app uses tricks that antivirus treats as malware', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|bat|ps1|cmd|vbs|json|html)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'src'));
  files.push(path.join(ROOT, 'Start Alex Bot.bat'), path.join(ROOT, 'package.json'));
  assert.ok(!fs.existsSync(path.join(ROOT, 'launch.ps1')), 'no PowerShell launcher is shipped');
  // Built from pieces so this test file itself doesn't contain the words antivirus looks for.
  const banned = [['Encoded', 'Command'], ['WindowStyle\\s+', 'Hidden'], ['Execution', 'Policy'], ['Unblock', '-File'], ['SetThread', 'ExecutionState'], ['Dll', 'Import'], ['power', 'shell'], ['\\\\Start', 'up\\\\'], ['\\.v', 'bs\\b'], ['w', 'script']].map(([a, b]) => new RegExp(a + b, 'i'));
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8').replace(/shell:startup/g, 'SHELL-STARTUP-TIP');
    for (const re of banned) assert.ok(!re.test(text), `${path.relative(ROOT, f)} contains ${re}`);
  }
  const bat = fs.readFileSync(path.join(ROOT, 'Start Alex Bot.bat'), 'utf8');
  assert.ok(bat.includes('\r\n'), 'the .bat has Windows line endings');
  assert.match(bat, /node src\\app\.js/);
});

test('the app window uses Microsoft Edge when it is installed', () => {
  const dir = tmpDir();
  const exe = path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  assert.equal(findEdge({ 'ProgramFiles(x86)': dir }), exe);
  assert.equal(findEdge({ ProgramFiles: path.join(dir, 'nope') }), null);
});
