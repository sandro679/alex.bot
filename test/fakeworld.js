// A fake "outside world" for end-to-end tests: Helius RPC + WebSocket, Jupiter and Telegram
// on one local HTTP server.

import { http, attachWebSocketServer, listen, readBody } from './helpers.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export async function createFakeWorld({ token = 'TOKEN', ownerId = 4242 } = {}) {
  const w = {
    token,
    ownerId,
    txs: new Map(),
    usdcAccounts: new Map(), // owner -> [token account]
    balances: new Map(), // `${owner}:${mint}` -> amount string
    lamports: 0,
    price: 100, // lamports per raw token unit
    mints: new Map(), // mint -> { mintAuthority, freezeAuthority, extensions } (default: a clean token)
    sent: [], // { id, text, markup }
    edits: [], // { messageId, text?, markup }
    updates: [], // not yet confirmed by the bot (see getUpdates below)
    nextUpdateId: 1,
    getUpdatesCalls: [], // { at, offset }
    intercept: null, // test hook: async (area, method, body) => 'drop' (never answer) or { status, body } (answer with that)
    nextMessageId: 1,
    subs: new Map(), // subscription id -> address
    ws: null,
    rpcCalls: [],
    requests: [], // S tests: every HTTP request this fake receives { at, method, url, apiKey } (additive)
  };
  let subId = 100;

  const server = http.createServer(async (req, res) => {
    w.requests.push({ at: Date.now(), method: req.method, url: req.url, apiKey: req.headers['x-api-key'] ?? null });
    const url = new URL(req.url, 'http://x');
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/rpc') {
      if (url.searchParams.get('api-key')?.startsWith('BAD')) return json({ jsonrpc: '2.0', error: { code: 401, message: 'invalid api key' } }, 401);
      const { id, method, params } = await readBody(req);
      w.rpcCalls.push(method);
      const result = (r) => json({ jsonrpc: '2.0', id, result: r });
      if (method === 'getTransaction') return result(w.txs.get(params[0]) ?? null);
      if (method === 'getBalance') return result({ value: w.lamports });
      if (method === 'getTokenAccountsByOwner') {
        const [owner, filter] = params;
        if (filter.mint === USDC_MINT && w.usdcAccounts.has(owner)) {
          return result({ value: w.usdcAccounts.get(owner).map((pubkey) => ({ pubkey, account: { data: { parsed: { info: { tokenAmount: { amount: '5', decimals: 6 } } } } } })) });
        }
        const amount = w.balances.get(`${owner}:${filter.mint}`);
        if (amount) return result({ value: [{ pubkey: 'acc', account: { data: { parsed: { info: { tokenAmount: { amount, decimals: 6 } } } } } }] });
        return result({ value: [] });
      }
      if (method === 'getAsset') return result({ token_info: { symbol: 'FOMOTEST' } });
      if (method === 'getAccountInfo') {
        const m = w.mints.get(params[0]) ?? {};
        return result({
          context: { slot: 1 },
          value: {
            owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000000000', isInitialized: true, mintAuthority: m.mintAuthority ?? null, freezeAuthority: m.freezeAuthority ?? null, ...(m.extensions ? { extensions: m.extensions } : {}) } }, program: 'spl-token' },
          },
        });
      }
      return result('ok');
    }
    if (url.pathname === '/jup/execute') {
      // R1: no test may execute a trade, even against this fake. Recorded by the tripwire, then refused.
      globalThis[Symbol.for('alexbot.no-live-tripwire')].hit('fake world /jup/execute');
      return json({ error: 'tests never execute trades' }, 403);
    }
    if (url.pathname === '/jup/order') {
      if ((await w.intercept?.('jupiter', 'order', Object.fromEntries(url.searchParams))) === 'drop') return req.socket.destroy();
      if (req.headers['x-api-key'] === 'BAD') return json({ error: 'Invalid API key' }, 401);
      const amount = BigInt(url.searchParams.get('amount'));
      const input = url.searchParams.get('inputMint');
      const output = url.searchParams.get('outputMint');
      let out;
      if (input === SOL_MINT && output === USDC_MINT) out = (amount * 200n) / 1000n; // $200 per SOL
      else if (input === SOL_MINT) out = amount / BigInt(w.price);
      else out = amount * BigInt(w.price);
      return json({ inAmount: amount.toString(), outAmount: out.toString(), transaction: null, router: 'metis' });
    }
    const tg = url.pathname.match(/^\/tg\/bot([^/]+)\/(\w+)$/);
    if (tg) {
      const body = await readBody(req);
      if (tg[1] !== w.token) return json({ ok: false, description: 'Unauthorized' }, 401);
      const method = tg[2];
      const hooked = await w.intercept?.('telegram', method, body);
      if (hooked === 'drop') return req.socket.destroy();
      if (hooked?.status) return json(hooked.body, hooked.status);
      if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true, username: 'alex_test_bot' } });
      if (method === 'sendMessage') {
        const id = w.nextMessageId++;
        w.sent.push({ id, chatId: body.chat_id, text: body.text, markup: body.reply_markup ?? null });
        return json({ ok: true, result: { message_id: id } });
      }
      if (method === 'editMessageText') {
        w.edits.push({ messageId: body.message_id, text: body.text, markup: body.reply_markup ?? null });
        return json({ ok: true, result: {} });
      }
      if (method === 'editMessageReplyMarkup') {
        w.edits.push({ messageId: body.message_id, markup: body.reply_markup ?? null });
        return json({ ok: true, result: {} });
      }
      if (method === 'getUpdates') {
        // Like real Telegram when a second copy of the bot polls with the same token.
        if (w.telegramConflict) {
          await new Promise((r) => setTimeout(r, 20));
          res.writeHead(409, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' }));
        }
        // Like real Telegram: "An update is considered confirmed as soon as getUpdates is called with
        // an offset higher than its update_id." Confirmed updates are deleted; unconfirmed ones are
        // delivered again (for example to a copy of the bot that restarted).
        const offset = body.offset ?? 0;
        w.getUpdatesCalls.push({ at: Date.now(), offset });
        if (offset > 0) w.updates = w.updates.filter((u) => u.update_id >= offset);
        const pick = () => w.updates.filter((u) => u.update_id >= offset).slice(0, body.limit ?? 100);
        let batch = pick();
        if (!batch.length) {
          await new Promise((r) => setTimeout(r, 50));
          batch = pick();
        }
        return json({ ok: true, result: batch });
      }
      return json({ ok: true, result: true });
    }
    res.writeHead(404).end();
  });

  attachWebSocketServer(server, (conn) => {
    w.ws = conn;
    conn.onText = (msg) => {
      if (msg.method === 'logsSubscribe') {
        const id = ++subId;
        w.subs.set(id, msg.params[0].mentions[0]);
        conn.send({ jsonrpc: '2.0', id: msg.id, result: id });
      } else if (msg.method === 'logsUnsubscribe') {
        w.subs.delete(msg.params[0]);
        conn.send({ jsonrpc: '2.0', id: msg.id, result: true });
      } else if (msg.id != null) {
        conn.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
    };
  });

  const port = await listen(server);
  w.base = `127.0.0.1:${port}`;
  w.env = {
    NO_POOL_COINS: '0', // v4.14.0: this world's trades show no launch curve (the rule: v4140-pool-coins.test.js)
      TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_ID: String(ownerId),
    TELEGRAM_API_BASE: `http://${w.base}/tg`,
    RPC_URL: `http://${w.base}/rpc`,
    WS_URL: `ws://${w.base}/ws`,
    JUPITER_BASE_URL: `http://${w.base}/jup`,
  };

  /** The user types a message (`ageSec`: sent that many seconds ago). Returns the update. */
  w.say = (text, from = ownerId, extra = {}, { ageSec = 0 } = {}) => {
    const u = {
      update_id: w.nextUpdateId++,
      message: { message_id: 9000 + w.nextUpdateId, text, date: Math.floor(Date.now() / 1000) - ageSec, from: { id: from, first_name: 'Alex', username: 'alexg', ...extra }, chat: { id: from, type: 'private' } },
    };
    w.updates.push(u);
    return u;
  };

  /** The user taps a button under message `messageId`. Returns the update. */
  w.tap = (data, messageId, from = ownerId) => {
    const u = { update_id: w.nextUpdateId++, callback_query: { id: `cq${w.nextUpdateId}`, data, from: { id: from }, message: { message_id: messageId, chat: { id: from } } } };
    w.updates.push(u);
    return u;
  };

  /** True while Telegram still holds `u` (the bot has not confirmed it yet). */
  w.unconfirmed = (u) => w.updates.some((x) => x.update_id === u.update_id);

  /** The WebSocket reports a new transaction mentioning `address`. */
  w.notifyLogs = (address, signature) => {
    // The newest subscription: after a reconnect the bot subscribes again, and the old id is dead.
    const entry = [...w.subs].reverse().find(([, a]) => a === address);
    if (!entry) throw new Error(`not subscribed to ${address}`);
    w.ws.send({ jsonrpc: '2.0', method: 'logsNotification', params: { subscription: entry[0], result: { context: { slot: 1 }, value: { signature, err: null, logs: [] } } } });
  };

  w.lastSent = (re) => [...w.sent].reverse().find((m) => re.test(m.text));
  w.buttons = (msg) => (msg?.markup?.inline_keyboard ?? []).flat();
  w.close = () => {
    server.closeAllConnections?.();
    server.close();
  };
  return w;
}
