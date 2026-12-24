// v4.16.0 own take-profit per wallet: one wallet's coins are sold in part at its own take-profit and the rest rides,
// while every other trader keeps the normal exits. Practice mode with fakes. Nothing reaches the internet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopyTrader } from '../src/trader.js';
import { Commands } from '../src/commands.js';
import { randomAddress, tmpStore, FakeJupiter, FakeRpc, quietLog } from './helpers.js';

const SOL = 1_000_000_000;
const AMOUNT = 1_000_000_000;

async function setup(over = {}) {
  const jupiter = new FakeJupiter();
  const [A, B] = [randomAddress(), randomAddress()];
  const defaults = { buySol: 0.5, dailyLimitSol: 50, maxOpenPositions: 20, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 35, takeProfitPct: 40, slippageBps: 0, maxChasePct: 0, trailingStopPct: 0, ladderPct: 200, crashExitPct: 40, safetyChecks: 0, dailyLossLimitSol: 0, smartSize: 0, ...over };
  const store = tmpStore();
  const trader = new CopyTrader({ store, rpc: new FakeRpc(), jupiter, notify: async () => {}, log: quietLog, defaults });
  await trader.addWallet(A, 'alpha');
  await trader.addWallet(B, 'bravo');
  const open = (source) => {
    const mint = randomAddress();
    trader.book()[mint] = { mint, symbol: 'T', source, amount: String(AMOUNT), costSol: 0.5, boughtSol: 0.5, peakSol: 0.5, openedAt: Date.now(), realizedSol: 0 };
    return mint;
  };
  /** One regular check with the coin worth `x` times what the whole of it cost. */
  const at = async (mint, x) => {
    jupiter.prices[mint] = (x * 0.5 * SOL) / AMOUNT;
    await trader.checkExits();
    return trader.book()[mint];
  };
  const last = () => trader.state.history.filter((h) => h.side === 'sell').at(-1);
  return { trader, store, A, B, open, at, last };
}

test('WT1 sells 70% at +60%, keeps the rest past every higher price, then sells it 30% below the peak', async () => {
  const { trader, A, open, at, last } = await setup();
  assert.deepEqual(trader.setWalletExit(A, { at: 60, share: 70, trail: 30 }), { at: 60, share: 70, trail: 30 });
  const m = open(A);
  assert.equal((await at(m, 1.45)).amount, String(AMOUNT), 'the normal +40% take-profit does not sell');
  const left = await at(m, 1.65);
  assert.equal(Number(left.amount), AMOUNT * 0.3);
  assert.match(last().reason, /sold 70% at \+65/);
  assert.equal(Number((await at(m, 1.6)).amount), AMOUNT * 0.3, 'selling a part is not read as a fall or a crash');
  assert.equal(Number((await at(m, 3.5)).amount), AMOUNT * 0.3, 'neither take-profit nor the +200% ladder sells again');
  assert.ok(await at(m, 2.6), '26% below the peak: kept');
  assert.equal(await at(m, 2.4), undefined);
  assert.match(last().reason, /trailing stop/);
  assert.equal(trader.state.walletStats.practice[A].wins, 1, 'one coin = one win');
});

test('WT2 another trader keeps the normal take-profit; a coin of a removed wallet too', async () => {
  const { trader, A, B, open, at, last } = await setup();
  trader.setWalletExit(A, { at: 60, share: 70, trail: 30 });
  assert.equal(await at(open(B), 1.45), undefined);
  assert.match(last().reason, /take-profit hit/);
  const m = open(A);
  trader.removeWallet(A);
  assert.equal(await at(m, 1.45), undefined);
});

test('WT3 the stop-loss still works, before and after the part sale; no trailing stop before it', async () => {
  const { trader, A, open, at, last } = await setup({ crashExitPct: 0 });
  trader.setWalletExit(A, { at: 60, share: 70, trail: 30 });
  const m = open(A);
  await at(m, 1.55);
  assert.ok(await at(m, 1.0), '35% below the peak, but nothing was sold yet');
  assert.equal(await at(m, 0.64), undefined);
  assert.match(last().reason, /stop-loss/);
  trader.setWalletExit(A, { at: 60, share: 70 });
  const n = open(A);
  await at(n, 1.7);
  assert.ok(await at(n, 0.9), 'no fall limit: the rest waits for the trader');
  assert.equal(await at(n, 0.6), undefined);
});

test('WT4 only a % = sell everything there; it works with every normal exit off, and also in the resume summary', async () => {
  const { trader, A, open, at } = await setup({ stopLossPct: 0, takeProfitPct: 0, ladderPct: 0, crashExitPct: 0 });
  assert.deepEqual(trader.setWalletExit(A, { at: 60 }), { at: 60, share: 100, trail: 0 });
  const m = open(A);
  assert.ok(await at(m, 1.55));
  trader.book()[m].lastValueSol = 0.85;
  assert.deepEqual(trader.resumeSummary().due.map((d) => d.kind), ['take-profit']);
  assert.equal(await at(m, 1.61), undefined);
});

test('WT5 bad values change nothing; kept when the wallet is added again; normal removes it', async () => {
  const { trader, A } = await setup();
  const rule = { at: 60, share: 70, trail: 30 };
  trader.setWalletExit(A, rule);
  for (const bad of [{}, { at: 0 }, { at: 'x' }, { at: true }, { at: 60, share: 0 }, { at: 60, share: 101 }, { at: 60, share: 70, trail: 100 }, { at: 60, share: 70, trail: -1 }]) assert.throws(() => trader.setWalletExit(A, bad), Error, JSON.stringify(bad));
  assert.throws(() => trader.setWalletExit(randomAddress(), rule), /Not copying/);
  await trader.addWallet(A, 'alpha2');
  assert.deepEqual(trader.exitRuleFor(A), rule);
  assert.equal(trader.setWalletExit(A, null), null);
});

test('WT6 Telegram: /takeprofit sets, shows and clears it', async () => {
  const { trader, A } = await setup();
  await trader.addWallet(randomAddress(), 'wallet 7');
  const sent = [];
  const cmd = new Commands({ trader, tg: { send: async (x) => sent.push(x), edit: async () => {}, editButtons: async () => {} }, keypair: null, rpc: null, stream: null, log: quietLog });
  await cmd.handle('takeprofit', ['alpha', '60', '70', '30']);
  assert.match(sent.at(-1), /sells 70% at \+60%, the rest when it sells or 30% below the peak/);
  assert.match(cmd.walletsView().text, /alpha<\/b>[^\n]*sells 70% at \+60%/);
  await cmd.handle('takeprofit', ['wallet', '7', '+80%']);
  assert.match(sent.at(-1), /wallet 7<\/b>: take-profit \+80%/);
  for (const args of [[], ['alpha'], ['wallet', '7'], ['nobody', '60'], ['alpha', 'x']]) {
    await cmd.handle('takeprofit', args);
    assert.match(sent.at(-1), /^Usage/, args.join(' '));
  }
  assert.deepEqual(trader.exitRuleFor(A), { at: 60, share: 70, trail: 30 }, 'a mistake changes nothing');
  assert.equal(cmd.groupOf({ cmd: 'takeprofit', args: ['alpha', '60', '70', '30'] }), `wallet-takeprofit:${A}`);
  assert.equal(cmd.isRerunnable('takeprofit'), true);
  await cmd.handle('takeprofit', ['alpha', 'normal']);
  assert.match(sent.at(-1), /normal take-profit again/);
  assert.equal(trader.exitRuleFor(A), null);
});
