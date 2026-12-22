// v4.10.0 copy speed (22 Dec 2026: "don't change anything, just make the bot much faster"). SP1-SP3: the feed's
// hint. SP4-SP9: answers asked early never change what is copied. SP10-SP13: connections that stay open.
// Nothing here reaches the internet or trades live.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import crypto from 'node:crypto';
import { CopyTrader } from '../src/trader.js';
import { tradeHint } from '../src/hint.js';
import { WalletStream } from '../src/stream.js';
import { WarmHost } from '../src/warm.js';
import { keepWarm, netFetch, warmReady } from '../src/net.js';
import { RUG_DEFAULTS } from '../src/rug-guard.js';
import { encode, decode } from '../src/base58.js';
import { SOL_MINT } from '../src/parse.js';
import { Rpc, RpcError } from '../src/rpc.js';
import { makeTx, tb, randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 3000) => {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(5)) if (await f()) return true;
  return false;
};
const newKey = () => encode(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));

/** One pump.fun TradeEvent as a log line. */
function event(mint, { sol = 1_000_000_000n, tokens = 1_000_000n, buy = true, cut = 0 } = {}) {
  const b = Buffer.alloc(121);
  Buffer.from([189, 219, 127, 211, 78, 230, 97, 238]).copy(b);
  Buffer.from(decode(mint)).copy(b, 8);
  b.writeBigUInt64LE(sol, 40);
  b.writeBigUInt64LE(tokens, 48);
  b[56] = buy ? 1 : 0;
  return `Program data: ${b.subarray(0, cut || b.length).toString('base64')}`;
}

test('SP1 the hint: one coin traded one way, summed; anything else is no hint', () => {
  const a = randomAddress();
  const b = randomAddress();
  assert.deepEqual(tradeHint(['Program log: hi', event(a)]), { side: 'buy', mint: a, sol: 1_000_000_000n, tokens: 1_000_000n });
  assert.equal(tradeHint([event(a), event(a)]).sol, 2_000_000_000n);
  assert.equal(tradeHint([event(a, { buy: false })]).side, 'sell');
  assert.equal(tradeHint([event(a), event(b)]), null, 'two coins');
  assert.equal(tradeHint([event(a), event(a, { buy: false })]), null, 'a buy and a sell');
  assert.equal(tradeHint([event(a, { tokens: 0n })]), null);
  assert.equal(tradeHint([event(a, { cut: 50 })]), null, 'cut short');
  for (const x of [null, undefined, 'x', [], [null, 5, 'Program data: ', 'Program data: %%%']]) assert.equal(tradeHint(x), null);
});

test('SP2 the feed passes the hint on, and is unchanged without one', () => {
  const s = new WalletStream({ url: 'ws://127.0.0.1:9', log: quietLog });
  s.subToKey.set(7, 'ADDR');
  const got = [];
  s.on('logs', (e) => got.push(e));
  const m = randomAddress();
  const send = (logs) => s.onMessage(JSON.stringify({ method: 'logsNotification', params: { subscription: 7, result: { value: { signature: 'S', err: null, logs } } } }));
  send([event(m)]);
  send(undefined);
  assert.equal(got[0].hint.mint, m);
  assert.ok(!('hint' in got[1]));
});

/** A trader whose services count their questions; `gate` holds the transaction back. */
async function setup({ settings = {}, rugcheck = null } = {}) {
  const jupiter = new FakeJupiter();
  const rpc = new FakeRpc();
  const defaults = { buySol: 0.1, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0, maxChasePct: 10, trailingStopPct: 0, ladderPct: 0, safetyChecks: 1, ...RUG_DEFAULTS, rugcheck: rugcheck ? 1 : 0, ...settings };
  const trader = new CopyTrader({ store: tmpStore(), rpc, jupiter, notify: async () => {}, log: quietLog, defaults, rugcheck });
  const A = newKey();
  await trader.addWallet(A, 'alpha');
  const m = randomAddress();
  jupiter.prices[m] = 1000;
  const paid = 1000 * 1_000_000;
  const tx = makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [100 * SOL, 500 * SOL, 0], post: [100 * SOL - paid - 5000 - RENT, 500 * SOL + paid, RENT], preTok: [], postTok: [tb(2, m, A, 1_000_000)] });
  let open;
  const gate = new Promise((r) => (open = r));
  rpc.waitForTransaction = async () => {
    await gate;
    return tx;
  };
  const buys = () => jupiter.orders.filter((o) => o.outputMint === m).length;
  const sellBacks = () => jupiter.orders.filter((o) => o.inputMint === m && o.outputMint === SOL_MINT).length;
  return { trader, jupiter, rpc, A, m, open, buys, sellBacks, hint: { side: 'buy', mint: m, sol: BigInt(paid), tokens: 1_000_000n } };
}

test('SP3 everything is asked while the transaction is still being read, once, and nothing is bought before it', async () => {
  const x = await setup();
  const run = x.trader.onSignature('s1', x.A, Date.now(), x.hint);
  await until(() => x.buys() === 1 && x.sellBacks() === 1);
  assert.deepEqual([x.buys(), x.sellBacks()], [1, 1], 'asked before the transaction arrived');
  assert.equal(Object.keys(x.trader.book()).length, 0, 'nothing bought on a hint');
  x.open();
  await run;
  assert.ok(x.trader.book()[x.m]);
  assert.deepEqual([x.buys(), x.sellBacks()], [1, 1], 'not asked twice');
  const h = x.trader.state.history.at(-1);
  assert.equal(h.early, true);
  assert.ok(Number.isInteger(h.decideMs) && h.decideMs >= 0);
  assert.equal(x.trader.early.size, 0);
  assert.equal(x.trader.mode, 'practice');
});

test('SP4 a hint for another coin, or for another amount, is thrown away', async () => {
  const x = await setup();
  const other = randomAddress();
  x.jupiter.prices[other] = 1;
  x.open();
  await x.trader.onSignature('s1', x.A, Date.now(), { ...x.hint, mint: other });
  assert.ok(x.trader.book()[x.m] && !x.trader.book()[other]);
  assert.equal(x.trader.state.history.at(-1).early, false);
  const y = await setup();
  const run = y.trader.onSignature('s1', y.A, Date.now(), y.hint);
  y.trader.setWalletBuySol(y.A, 0.2); // the size changed while the transaction was read
  y.open();
  await run;
  assert.equal(y.trader.book()[y.m].costSol, 0.2);
  assert.equal(y.trader.state.history.at(-1).early, false);
});

test('SP5 the same buys are refused with a hint as without one', async () => {
  const cases = {
    'price ran away': (x) => (x.jupiter.prices[x.m] = 1200),
    'freezable coin': (x) => (x.rpc.getMintInfo = async () => ({ isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: 'F', extensions: [], transferFeeBps: 0 })),
    'no way to sell': (x) => {
      const real = x.jupiter.quoteOut.bind(x.jupiter);
      x.jupiter.quoteOut = async (i, o, a) => {
        if (o === SOL_MINT) throw Object.assign(new Error('Jupiter: No routes found'), { status: 400, retryable: false });
        return real(i, o, a);
      };
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    const reasons = [];
    for (const withHint of [false, true]) {
      const x = await setup();
      change(x);
      x.open();
      await x.trader.onSignature('s1', x.A, Date.now(), withHint ? x.hint : null);
      assert.ok(!x.trader.book()[x.m], `${name}, hint ${withHint}`);
      reasons.push(x.trader.state.skips.at(-1).reason);
    }
    assert.equal(reasons[0], reasons[1], name);
  }
});

test('SP6 a coin too new to be read early is asked again: an early "no" or "unknown" never counts', async () => {
  const seen = [];
  const rugcheck = { baseUrl: 'x', summary: async (mint, o) => (seen.push(o?.again ?? false), o?.again ? { risks: [], score: 1 } : null) };
  const x = await setup({ rugcheck });
  const mintInfo = x.rpc.getMintInfo.bind(x.rpc);
  const quoteOut = x.jupiter.quoteOut.bind(x.jupiter);
  const order = x.jupiter.order.bind(x.jupiter);
  let ready = false;
  x.rpc.getMintInfo = async (m) => (ready ? mintInfo(m) : null);
  x.jupiter.quoteOut = async (...a) => {
    if (!ready) throw Object.assign(new Error('Jupiter: No routes found'), { status: 400, retryable: false });
    return quoteOut(...a);
  };
  x.jupiter.order = async (o) => {
    if (!ready) throw Object.assign(new Error('Jupiter: No routes found'), { status: 400, retryable: false });
    return order(o);
  };
  const run = x.trader.onSignature('s1', x.A, Date.now(), x.hint);
  await sleep(30);
  ready = true;
  x.open();
  await run;
  assert.ok(x.trader.book()[x.m], x.trader.state.skips.at(-1)?.reason);
  assert.deepEqual(seen, [false, true]);
});

test('SP7 a RugCheck danger that is only known the second time still blocks', async () => {
  const danger = { risks: [{ name: 'Creator history of rugged tokens', level: 'danger' }], score: 9 };
  const blockedWithout = await setup({ rugcheck: { summary: async () => danger } });
  blockedWithout.open();
  await blockedWithout.trader.onSignature('s1', blockedWithout.A, Date.now());
  assert.match(blockedWithout.trader.state.skips.at(-1).reason, /rug shield/);
  const x = await setup({ rugcheck: { summary: async (m, o) => (o?.again ? danger : null) } });
  x.open();
  await x.trader.onSignature('s1', x.A, Date.now(), x.hint);
  assert.equal(x.trader.state.skips.at(-1).reason, blockedWithout.trader.state.skips.at(-1).reason);
});

test('SP8 an early price that is too old is asked again', async () => {
  const x = await setup();
  let shift = 0;
  x.trader.now = () => Date.now() + shift;
  const run = x.trader.onSignature('s1', x.A, Date.now(), x.hint);
  await until(() => x.buys() === 1);
  x.jupiter.prices[x.m] = 1050;
  shift = 2000;
  x.open();
  await run;
  assert.equal(x.buys(), 2);
  assert.ok(Math.abs(x.trader.state.history.at(-1).gapPct - 5) < 1.5, String(x.trader.state.history.at(-1).gapPct));
});

test('SP9 nothing is asked early for a buy that would be refused anyway', async () => {
  const off = {
    paused: (x) => x.trader.setPaused(true),
    'trader paused': (x) => (x.trader.state.wallets[x.A].paused = true),
    'coin type': (x) => (x.trader.state.overrides.onlyPump = 1),
    'a sell': (x) => (x.hint.side = 'sell'),
    'small buy': (x) => (x.hint.sol = 1000n),
    'book full': (x) => (x.trader.state.overrides.maxOpenPositions = 0),
    'daily limit': (x) => (x.trader.daily().spent.practice = 50),
    'loss limit': (x) => {
      x.trader.state.overrides.dailyLossLimitSol = 1;
      x.trader.daily().pnl.practice = -1;
    },
  };
  for (const [name, change] of Object.entries(off)) {
    const x = await setup();
    change(x);
    assert.equal(x.trader.askEarly(x.A, x.hint), null, name);
    assert.equal(x.jupiter.orders.length, 0, name);
  }
  // Live mode, on a stand-in that has nothing to ask or trade with (no test may put a real trader in live mode).
  assert.equal(CopyTrader.prototype.askEarly.call({ mode: 'live', state: { wallets: {} } }, 'A', { side: 'buy' }), null);
  assert.equal(CopyTrader.prototype.takeEarly.call({ early: new Map([['s:A', { mint: 'm', lamports: 1n }]]) }, 'live', 'A', 's', 'm', 1n), null);
});

/** A local HTTP/2 server without TLS. */
async function h2server(onStream) {
  const server = http2.createServer();
  const sessions = new Set();
  server.on('session', (s) => sessions.add(s));
  server.on('stream', onStream);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, sessions, close: () => (sessions.forEach((s) => s.destroy()), new Promise((r) => server.close(r))) };
}
const echo = (stream, h) => {
  let body = '';
  stream.on('data', (d) => (body += d));
  stream.on('end', () => {
    stream.respond({ ':status': h[':path'] === '/busy' ? 429 : 200, 'content-type': 'application/json' });
    stream.end(JSON.stringify({ path: h[':path'], method: h[':method'], key: h['x-api-key'] ?? null, body }));
  });
};

test('SP10 reads share one open connection and come back as normal answers', async () => {
  const s = await h2server(echo);
  const stop = keepWarm([s.url, 'nonsense', 'https://not-this-protocol.test'], { protocol: 'http:' });
  try {
    assert.ok(await until(() => warmReady(s.url)));
    const got = await Promise.all([
      netFetch('X', `${s.url}/a?b=1`, { headers: { 'X-Api-Key': 'k' } }).then((r) => r.json()),
      netFetch('X', `${s.url}/rpc`, { method: 'POST', readOnly: true, body: '{"a":1}' }).then((r) => r.json()),
    ]);
    assert.deepEqual(got, [{ path: '/a?b=1', method: 'GET', key: 'k', body: '' }, { path: '/rpc', method: 'POST', key: null, body: '{"a":1}' }]);
    const busy = await netFetch('X', `${s.url}/busy`);
    assert.deepEqual([busy.status, busy.ok], [429, false]);
    assert.equal(s.sessions.size, 1);
  } finally {
    stop();
    await s.close();
  }
  assert.equal(warmReady(s.url), null);
});

test('SP11 only reads use the open connection; a failing one falls back to fetch', async (t) => {
  const s = await h2server((stream, h) => {
    stream.on('error', () => {});
    if (h[':path'] === '/broken') stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
    else echo(stream, h);
  });
  const stop = keepWarm([s.url], { protocol: 'http:' });
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url) => (fetched.push(new URL(url).pathname), new Response('{"from":"fetch"}')));
  try {
    assert.ok(await until(() => warmReady(s.url)));
    await netFetch('X', `${s.url}/read`);
    assert.deepEqual(fetched, []);
    await netFetch('Jupiter', `${s.url}/execute`, { method: 'POST', body: '{}' });
    assert.deepEqual(fetched, ['/execute'], 'a trade is never sent over it (it could be sent twice)');
    assert.deepEqual(await (await netFetch('X', `${s.url}/broken`)).json(), { from: 'fetch' });
  } finally {
    stop();
    await s.close();
  }
});

test('SP12 a silent connection costs at most the short wait, then fetch answers', async (t) => {
  const s = await h2server(() => {});
  const stop = keepWarm([s.url], { protocol: 'http:' });
  t.mock.method(globalThis, 'fetch', async () => new Response('{"from":"fetch"}'));
  try {
    assert.ok(await until(() => warmReady(s.url)));
    const from = Date.now();
    assert.deepEqual(await (await netFetch('X', `${s.url}/a`)).json(), { from: 'fetch' });
    assert.ok(Date.now() - from >= 600);
  } finally {
    stop();
    await s.close();
  }
});

test('SP13 a closed connection is opened again, a dead one is noticed, and stop() ends it', async () => {
  const s = await h2server(echo);
  const h = new WarmHost(s.url, { retryMinMs: 20 });
  h.start();
  assert.ok(await until(() => h.ready));
  [...s.sessions][0].destroy();
  assert.ok(await until(() => h.stats.opened === 2 && h.ready), 'opened again');
  h.session.ping = (cb) => (void cb, true); // the answer never comes
  h.pingAnswerMs = 20;
  h.ping(h.session);
  assert.ok(await until(() => h.stats.opened === 3 && h.ready), 'dead one replaced');
  h.stop();
  assert.equal(await h.request(`${s.url}/a`), null);
  await sleep(60);
  assert.equal(h.session, null);
  await s.close();
  const none = new WarmHost('http://127.0.0.1:9', { retryMinMs: 20 });
  none.start();
  assert.equal(await none.request('http://127.0.0.1:9/'), null, 'no server: no answer, no error');
  none.stop();
});

test('SP14 the read of a plain http/1 server is unchanged', async () => {
  const server = http.createServer((q, r) => r.end('{"ok":1}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  assert.deepEqual(await (await netFetch('X', `http://127.0.0.1:${server.address().port}/`)).json(), { ok: 1 });
  await new Promise((r) => server.close(r));
});

/** Rpc.waitForTransaction on a mocked clock; `answer(n)` gives [ms until the answer, value or error] for read n. */
async function reads(t, answer, untilMs) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const rpc = new Rpc('http://127.0.0.1:9', { log: quietLog });
  const at = [];
  rpc.getTransaction = () => {
    const [ms, v] = answer(at.push(Date.now()));
    return new Promise((r, j) => setTimeout(() => (v instanceof Error ? j(v) : r(v)), ms));
  };
  let result;
  let doneAt = null;
  rpc.waitForTransaction('sig').then((x) => ((result = x), (doneAt = Date.now())));
  for (let i = 0; i <= untilMs && doneAt == null; i++) {
    for (let k = 0; k < 6; k++) await new Promise((r) => setImmediate(r));
    if (doneAt == null) t.mock.timers.tick(1);
  }
  return { at, result, doneAt, rpc };
}

test('SP15 the second read starts 100 ms after the first started, and the first good answer wins', async (t) => {
  const r = await reads(t, (n) => [100, n >= 2 ? { n } : null], 1000);
  assert.deepEqual(r.result, { n: 2 });
  assert.ok(r.doneAt >= 199 && r.doneAt <= 203, `done at ${r.doneAt} ms (was 300)`);
});

test('SP16 slow answers never pile up, and after the first few it reads one at a time', async (t) => {
  const r = await reads(t, () => [400, null], 3000);
  for (let i = 3; i < r.at.length; i++) assert.ok(r.at[i] - r.at[i - 3] >= 399, `more than 3 at once at read ${i}`);
  for (let i = 7; i < r.at.length; i++) assert.ok(r.at[i] - r.at[i - 1] >= 499, `read ${i} did not wait`);
});

test('SP17 rate limited: it waits before asking again; a trade that never shows up gives null', async (t) => {
  const r = await reads(t, (n) => [10, n === 1 ? new RpcError('busy', 429) : { n }], 2000);
  assert.deepEqual(r.result, { n: 2 });
  assert.ok(r.at[1] >= 600, String(r.at[1]));
  t.mock.timers.reset();
  const none = await reads(t, () => [10, null], 9000);
  assert.equal(none.result, null);
  assert.ok(none.doneAt >= 8000);
});
