// v4.9.9: the trader list and tools/traders/add-traders.mjs.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_LIST, MAX_WALLETS, plan, readList, run } from '../tools/traders/add-traders.mjs';
import { isAddress } from '../src/base58.js';

/** A local stand-in for the bot's dashboard: only the calls the tool may make. */
async function fakeBot(t, { mode = 'practice', wallets = [] } = {}) {
  const bot = { mode, wallets: [...wallets], posts: [] };
  const srv = http.createServer(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    const send = (code, j) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(j));
    if (req.headers['x-alex-bot'] !== '1') return send(403, { error: 'no header' });
    if (req.method === 'GET' && req.url === '/api/state') return send(200, { mode: bot.mode, wallets: bot.wallets });
    const body = JSON.parse(b);
    bot.posts.push([req.url, body]);
    if (req.url === '/api/wallets/add') bot.wallets.push(body);
    else if (req.url === '/api/wallets/remove') bot.wallets = bot.wallets.filter((w) => w.address !== body.address);
    else return send(404, { error: 'not allowed' });
    return send(200, { ok: true });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  bot.base = `http://127.0.0.1:${srv.address().port}`;
  return bot;
}
const mine = { address: '7zTnUTHMd5qFUpZrrbXazpvGwC1Hvb3g5rFjnFAygLSo', name: 'Apollo' };
const quiet = () => {};

test('T1: the v4.9.9 list has 2 early buyers, all valid, none of the removed ones', () => {
  const l = readList(DEFAULT_LIST);
  assert.equal(l.length, 2);
  assert.equal(l.filter((t) => t.early).length, 2);
  for (const t of l) assert.ok(isAddress(t.address), t.name);
  for (const t of l) assert.ok(!/^(HoXVLSy7|qzzz1t5K|9MgwEipZ)/.test(t.address), `${t.name} was removed earlier`);
});

test('T2: without --add nothing changes', async (t) => {
  const bot = await fakeBot(t, { wallets: [mine] });
  const r = await run({ base: bot.base, log: quiet });
  assert.equal(r.todo.length, 2);
  assert.deepEqual(bot.posts, []);
});

test('T3: --add adds only the missing ones, --remove takes exactly the list out again', async (t) => {
  const l = readList(DEFAULT_LIST);
  const bot = await fakeBot(t, { wallets: [mine, { address: l[0].address, name: 'my own name' }] });
  await run({ base: bot.base, add: true, log: quiet });
  assert.equal(bot.posts.length, 1);
  assert.ok(bot.posts.every(([u]) => u === '/api/wallets/add'));
  assert.equal(bot.wallets.length, 3);
  assert.equal(bot.wallets.find((w) => w.address === l[0].address).name, 'my own name');
  await run({ base: bot.base, add: true, log: quiet }); // a second run adds nothing
  assert.equal(bot.posts.length, 1);
  await run({ base: bot.base, remove: true, log: quiet });
  assert.deepEqual(bot.wallets, [mine]);
});

test('T4: live mode is refused, nothing is sent', async (t) => {
  const bot = await fakeBot(t, { mode: 'live', wallets: [mine] });
  await assert.rejects(run({ base: bot.base, add: true, log: quiet }), /not in practice mode/);
  assert.deepEqual(bot.posts, []);
});

test('T5: the 25-trader limit and a name already in use stop it before anything is added', () => {
  const l = readList(DEFAULT_LIST);
  const many = Array.from({ length: MAX_WALLETS - 1 }, (_, i) => ({ address: `a${i}`, name: `w${i}` }));
  assert.throws(() => plan(l, many), /at most 25/);
  assert.equal(plan(l, many.slice(1)).todo.length, 2);
  assert.throws(() => plan(l, [{ address: 'x', name: 'TIM' }]), /already use the name/);
});

test('T6: a bad list is refused', () => {
  const f = path.join(os.tmpdir(), `traders-${process.pid}.json`);
  const bad = (traders, re) => {
    fs.writeFileSync(f, JSON.stringify({ traders }));
    assert.throws(() => readList(f), re);
  };
  try {
    bad([], /no traders/);
    bad([{ name: 'a', address: 'nope' }], /Not a Solana address/);
    bad([mine, { ...mine, name: 'b' }], /Address used twice/);
    bad([mine, { address: 'E1wBzPvSWNaFiViCr5vGCAeMkZJqj3pWTM8oedSD4QMb', name: 'apollo' }], /Name used twice/);
  } finally {
    fs.rmSync(f, { force: true });
  }
});
