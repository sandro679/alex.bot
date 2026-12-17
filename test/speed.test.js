// Speed benchmark through the whole bot (fake Helius, Jupiter and Telegram on this PC):
// from "the feed reports a trade" to "the copy is done", for 30 trades. On the real internet,
// add the time Helius and Jupiter take to answer.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startBot } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { waitFor, makeTx, tb, randomAddress, tmpDir, quietLog } from './helpers.js';
import { createFakeWorld, USDC_MINT } from './fakeworld.js';

const SOL = 1_000_000_000;
const RENT = 2_039_280;

test('speed: 30 copied buys through the whole bot, with all protections on', async () => {
  const world = await createFakeWorld();
  // v4.9.0: one trader buys 30 coins here, so the rug shield's per-trader limits (3 coins, 1.5 SOL) are
  // lifted for this test only; every other protection, the rug shield's buy checks included, stays on.
  const config = loadConfig({ env: { ...world.env, DATA_DIR: tmpDir(), WALLET_FILE: path.join(tmpDir(), 'w.json'), MAX_OPEN_POSITIONS: '100', DAILY_LIMIT_SOL: '100', RUG_TRADER_MAX_OPEN: '0', RUG_TRADER_MAX_SOL: '0' }, envFile: null });
  const bot = await startBot(config, { log: quietLog });
  try {
    await waitFor(() => world.lastSent(/Bot started/), { what: 'start' });
    const TRADER = randomAddress();
    const USDC = randomAddress();
    world.usdcAccounts.set(TRADER, [USDC]);
    await bot.trader.addWallet(TRADER, 'speedy');
    await waitFor(() => [...world.subs.values()].includes(USDC), { what: 'subscription' });

    const times = [];
    for (let i = 0; i < 30; i++) {
      const mint = randomAddress();
      world.txs.set(`S${i}`, makeTx({ keys: [randomAddress(), USDC, randomAddress()], pre: [3 * SOL, RENT, 0], post: [3 * SOL - 5000 - RENT, RENT, RENT], preTok: [tb(1, USDC_MINT, TRADER, 100_000_000)], postTok: [tb(1, USDC_MINT, TRADER, 50_000_000), tb(2, mint, TRADER, 1_000_000)] }));
      const t0 = performance.now();
      world.notifyLogs(USDC, `S${i}`);
      await waitFor(() => bot.trader.book()[mint], { what: `copy ${i}`, intervalMs: 5 });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p50 = times[15];
    const p95 = times[28];
    console.log(`# copy time inside the bot: median ${p50.toFixed(0)} ms, 95th percentile ${p95.toFixed(0)} ms, worst ${times.at(-1).toFixed(0)} ms`);
    assert.equal(Object.keys(bot.trader.book()).length, 30);
    assert.ok(p95 < 1500, `95% of copies done within 1.5 s inside the bot (was ${p95.toFixed(0)} ms)`);
  } finally {
    await bot.stop();
    world.close();
  }
});
