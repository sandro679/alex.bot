// Fewer repeated network calls: coin names are remembered, and screens reuse fresh prices.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Rpc } from '../src/rpc.js';
import { CopyTrader } from '../src/trader.js';
import { createFakeWorld } from './fakeworld.js';
import { randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

test('coin names are looked up once, not on every buy, skip and screen', async () => {
  const world = await createFakeWorld();
  try {
    const rpc = new Rpc(world.env.RPC_URL, { log: quietLog });
    const M = randomAddress();
    for (let i = 0; i < 5; i++) assert.deepEqual(await rpc.getTokenInfo(M), { symbol: 'FOMOTEST', name: null });
    assert.equal(world.rpcCalls.filter((c) => c === 'getAsset').length, 1);
    await rpc.getTokenInfo(randomAddress());
    assert.equal(world.rpcCalls.filter((c) => c === 'getAsset').length, 2, 'a different coin is a new lookup');
  } finally {
    world.close();
  }
});

test('screens reuse a price that is a few seconds old; the exit checks always ask fresh', async () => {
  let now = 1_000_000;
  const jupiter = new FakeJupiter();
  const trader = new CopyTrader({ store: tmpStore(), rpc: new FakeRpc(), jupiter, log: quietLog, defaults: {}, now: () => now });
  const pos = { mint: randomAddress(), amount: '1000', costSol: 0.1 };
  await trader.positionValue(pos);
  const calls = () => jupiter.orders.length;
  const base = calls();
  await trader.positionValue(pos, { maxAgeMs: 15_000 });
  assert.equal(calls(), base, 'reused');
  now += 20_000;
  await trader.positionValue(pos, { maxAgeMs: 15_000 });
  assert.equal(calls(), base + 1, 'too old: asked again');
  await trader.positionValue(pos);
  assert.equal(calls(), base + 2, 'no maxAge: always fresh');
});
