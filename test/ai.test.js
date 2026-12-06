// The chat brain, against fake Claude and Grok servers that script their answers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiAgent, trimHistory, systemPrompt, forgetThinking } from '../src/ai.js';
import { createToolbox, TOOL_DEFINITIONS } from '../src/assistant-tools.js';
import { CopyTrader } from '../src/trader.js';
import fs from 'node:fs';
import { fakeAiServer, thinkingSignature } from './fakeai.js';
import { FOMO_RELAYER } from '../src/parse.js';
import { randomAddress, tmpStore, tmpDir, FakeJupiter, FakeRpc, quietLog, makeTx, tb } from './helpers.js';

const DEFAULTS = { buySol: 0.1, dailyLimitSol: 1, maxOpenPositions: 5, minTraderBuySol: 0.05, solReserve: 0.03, stopLossPct: 0, takeProfitPct: 0, slippageBps: 0 };

function makeTrader() {
  const store = tmpStore();
  const rpc = new FakeRpc();
  const jupiter = new FakeJupiter();
  const trader = new CopyTrader({ store, rpc, jupiter, notify: async () => {}, log: quietLog, defaults: DEFAULTS });
  return { trader, rpc, jupiter, store };
}

const claudeToolUse = (name, input, id = 'tu1') => () => ({ content: [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use', id, name, input }], stop_reason: 'tool_use' });
const claudeText = (text) => () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });

test('Claude: calls tools, feeds results back, and replies', async () => {
  const ai = await fakeAiServer();
  const { trader } = makeTrader();
  const A = randomAddress();
  try {
    const toolbox = createToolbox({ trader });
    const agent = new AiAgent({ provider: 'claude', apiKey: 'sk-ant-test-key-123456789', baseUrl: ai.url, toolbox, log: quietLog });
    ai.script.push(claudeToolUse('add_wallet', { address: A, name: 'king' }), claudeToolUse('change_setting', { setting: 'buy', value: 0.25 }, 'tu2'), claudeText('Done! Copying king with 0.25 SOL per buy.'));
    const r = await agent.chat('telegram', `copy ${A} as king and use 0.25 sol`);
    assert.equal(r.text, 'Done! Copying king with 0.25 SOL per buy.');
    assert.deepEqual(r.steps, [{ tool: 'add_wallet', ok: true }, { tool: 'change_setting', ok: true }]);
    // Step 1 (approved requirement change: the AI no longer acts without your tap). Its two changes are
    // only Approve buttons: nothing has changed until each is tapped, and each works once.
    assert.equal(trader.state.wallets[A], undefined, 'not copied before the tap');
    assert.equal(trader.settings().buySol, 0.1, 'buy size unchanged before the tap');
    assert.deepEqual(r.actions.map((a) => [a.kind, a.label]), [['approve', `Start copying king (${A})`], ['approve', 'Change "SOL per copied buy" to 0.25']]);
    for (const a of r.actions) assert.equal((await toolbox.approve(a.id)).ok, true);
    assert.equal(trader.state.wallets[A].name, 'king');
    assert.equal(trader.settings().buySol, 0.25);
    for (const a of r.actions) assert.match((await toolbox.approve(a.id)).error, /already used/);

    // The request was a proper Anthropic Messages call with tools and the tool results.
    const first = ai.requests[0];
    assert.equal(first.path, '/v1/messages');
    assert.equal(first.key, 'sk-ant-test-key-123456789');
    assert.equal(first.body.model, 'claude-haiku-5-5');
    assert.equal(first.body.tools.length, TOOL_DEFINITIONS.length);
    assert.ok(first.body.tools.every((t) => t.input_schema?.type === 'object'));
    assert.match(first.body.system, /cannot switch to live/);
    const second = ai.requests[1].body.messages;
    const toolResult = second.at(-1).content[0];
    assert.equal(toolResult.type, 'tool_result');
    assert.equal(toolResult.tool_use_id, 'tu1');
    assert.match(toolResult.content, /"ok":true/);

    // Conversation memory: the next message includes the earlier turn.
    ai.script.push(claudeText('You copy 1 wallet.'));
    await agent.chat('telegram', 'how many wallets?');
    const msgs = ai.requests.at(-1).body.messages;
    assert.equal(msgs[0].content, `copy ${A} as king and use 0.25 sol`);
    assert.equal(msgs.at(-1).content, 'how many wallets?');
    // Separate conversations don't mix.
    ai.script.push(claudeText('Hi'));
    await agent.chat('app', 'hello');
    assert.equal(ai.requests.at(-1).body.messages.length, 1);
  } finally {
    ai.close();
  }
});

// Newer Claude models think first; the thinking is signed for the exact system prompt.
const claudeThinkTool = (name, input, id = 'tu1') => (body) => ({
  content: [{ type: 'thinking', thinking: 'I should look this up.', signature: thinkingSignature(body.system) }, { type: 'tool_use', id, name, input }],
  stop_reason: 'tool_use',
});
const claudeThinkText = (text) => (body) => ({
  content: [{ type: 'thinking', thinking: 'Done.', signature: thinkingSignature(body.system) }, { type: 'text', text }],
  stop_reason: 'end_turn',
});

test('Claude thinking: the clock moving between steps or turns never breaks a chat', async () => {
  const ai = await fakeAiServer();
  const { trader } = makeTrader();
  // A clock that jumps 61 seconds every time it is read, so the time in the prompt always changes.
  let t = Date.parse('2026-11-22T00:59:00Z');
  const now = () => new Date((t += 61_000));
  try {
    const agent = new AiAgent({ provider: 'claude', apiKey: 'sk-ant-test-key-123456789', baseUrl: ai.url, toolbox: createToolbox({ trader }), log: quietLog, now });
    ai.script.push(claudeThinkTool('get_overview', {}), claudeThinkTool('get_results', {}, 'tu2'), claudeThinkText('You have no trades yet.'));
    const r = await agent.chat('app', 'How am I doing?');
    assert.equal(r.text, 'You have no trades yet.');
    assert.deepEqual(r.steps, [{ tool: 'get_overview', ok: true }, { tool: 'get_results', ok: true }]);
    // Every step of one turn sent the very same system prompt.
    assert.equal(new Set(ai.requests.map((q) => q.body.system)).size, 1);
    // The thinking from step 1 was sent back unchanged in step 2 (Claude needs it mid-turn).
    assert.equal(ai.requests[1].body.messages[1].content[0].type, 'thinking');

    // Next turn: new time in the prompt, and the old thinking is not sent again.
    ai.script.push(claudeThinkTool('list_positions', {}, 'tu3'), claudeThinkText('Nothing open.'));
    const r2 = await agent.chat('app', 'What do I hold?');
    assert.equal(r2.text, 'Nothing open.');
    const sent = ai.requests.at(-1).body.messages;
    assert.equal(sent[0].content, 'How am I doing?');
    const oldTurn = sent.slice(0, sent.findIndex((m) => m.content === 'What do I hold?'));
    assert.ok(oldTurn.every((m) => !Array.isArray(m.content) || m.content.every((b) => b.type !== 'thinking')));
  } finally {
    ai.close();
  }
});

test('forgetThinking removes only thinking blocks and never leaves an empty message', () => {
  const out = forgetThinking([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'redacted_thinking', data: 'y' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'tool_use', id: 'a', name: 'n', input: {} }] },
  ]);
  assert.equal(out[0].content, 'hi');
  assert.deepEqual(out[1].content, [{ type: 'text', text: '(thought about it)' }]);
  assert.deepEqual(out[2].content.map((b) => b.type), ['tool_use']);
});

test('Grok (OpenAI-style): tool calls and replies work the same way', async () => {
  const ai = await fakeAiServer();
  const { trader } = makeTrader();
  try {
    const agent = new AiAgent({ provider: 'grok', apiKey: 'xai-test-key-1234567890', baseUrl: ai.url, toolbox: createToolbox({ trader }), log: quietLog });
    ai.script.push(
      () => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'set_paused', arguments: '{"paused":true}' } }] } }] }),
      () => ({ choices: [{ message: { role: 'assistant', content: 'Paused. Sells are still copied.' } }] }),
    );
    const r = await agent.chat('app', 'stop buying for now');
    assert.equal(r.text, 'Paused. Sells are still copied.');
    assert.equal(trader.state.paused, true);
    const req = ai.requests[0];
    assert.equal(req.path, '/chat/completions');
    assert.equal(req.key, 'xai-test-key-1234567890');
    assert.equal(req.body.model, 'grok-4.7');
    assert.equal(req.body.messages[0].role, 'system');
    assert.equal(req.body.tools[0].type, 'function');
    const toolMsg = ai.requests[1].body.messages.find((m) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'c1');
    assert.match(toolMsg.content, /"paused":true/);
  } finally {
    ai.close();
  }
});

test('selling through chat only prepares a confirm button; it never sells by itself', async () => {
  const ai = await fakeAiServer();
  const { trader, jupiter } = makeTrader();
  const A = randomAddress();
  const MINT = randomAddress();
  try {
    await trader.addWallet(A, 'a');
    const SOL = 1e9;
    const buy = makeTx({ keys: [A, randomAddress(), randomAddress()], pre: [10 * SOL, 50 * SOL, 0], post: [9 * SOL - 5000 - 2039280, 51 * SOL, 2039280], postTok: [tb(2, MINT, A, 1e6)] });
    await trader.processTx(buy, 'b', [A], Date.now());
    const pos = trader.book()[MINT];
    pos.symbol = 'DOGE';
    const agent = new AiAgent({ provider: 'claude', apiKey: 'sk-ant-test-key-123456789', baseUrl: ai.url, toolbox: createToolbox({ trader }), log: quietLog });
    ai.script.push(claudeToolUse('prepare_sell', { token: '$doge' }), claudeText('Tap the button to sell $DOGE.'));
    const ordersBefore = jupiter.orders.length;
    const r = await agent.chat('app', 'sell my doge');
    assert.deepEqual(r.actions, [{ kind: 'sell', mode: 'practice', mint: MINT, label: 'Sell $DOGE' }]);
    assert.ok(trader.book()[MINT], 'still holding: nothing sold yet');
    assert.ok(jupiter.orders.slice(ordersBefore).every((o) => !o.taker), 'only a price check, no trade');

    ai.script.push(claudeToolUse('prepare_sell', { token: 'all' }), claudeText('Tap to sell all.'));
    assert.equal((await agent.chat('app', 'sell everything')).actions[0].kind, 'sell_all');

    ai.script.push(claudeToolUse('prepare_sell', { token: 'NOPE' }), claudeText('You do not hold that.'));
    const r3 = await agent.chat('app', 'sell nope');
    assert.deepEqual(r3.actions, []);
    assert.match(JSON.stringify(ai.requests.at(-1).body.messages.at(-1)), /No open practice position/);
  } finally {
    ai.close();
  }
});

test('tools: overview, results, wallet check, bad input and unknown tools', async () => {
  const { trader, rpc } = makeTrader();
  const W = randomAddress();
  const MINT = randomAddress();
  const box = createToolbox({ trader });
  const ov = await box.run('get_overview', {});
  assert.equal(ov.mode, 'practice');
  assert.equal(ov.settings.buy.value, 0.1);
  assert.deepEqual(await box.run('add_wallet', { address: 'nope' }), { error: 'Not a valid Solana wallet address' });
  assert.match((await box.run('change_setting', { setting: 'buy', value: -5 })).error, /between/);
  assert.match((await box.run('remove_wallet', { wallet: 'ghost' })).error, /No copied wallet/);
  assert.match((await box.run('launch_rockets', {})).error, /Unknown tool/);
  assert.ok(!TOOL_DEFINITIONS.some((t) => /live|key|withdraw|send/i.test(t.name)), 'no tool can go live, move money or read keys');

  // check_wallet reads recent transactions and finds the trades.
  const SOL = 1e9;
  rpc.getSignaturesForAddress = async () => [{ signature: 'S1', blockTime: 1_790_000_000 }, { signature: 'S2', blockTime: 1_790_000_600, err: null }];
  rpc.getTransaction = async (sig) =>
    sig === 'S1'
      ? makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [10 * SOL, 1, 0], post: [9.5 * SOL, 1, 2039280], postTok: [tb(2, MINT, W, 5)] })
      : makeTx({ keys: [W, randomAddress(), randomAddress()], pre: [9 * SOL, 1, 2039280], post: [9.8 * SOL, 1, 2039280], preTok: [tb(2, MINT, W, 5)], postTok: [] });
  const cw = await box.run('check_wallet', { address: W });
  assert.equal(cw.trades_found, 2);
  assert.equal(cw.buys, 1);
  assert.equal(cw.sells, 1);
  assert.equal(cw.recent.find((x) => x.side === 'buy').token, '$TEST');
  assert.equal(cw.hours_covered, 0.2);
  assert.equal(cw.could_not_read, 0);
  assert.equal(cw.not_trades, 0);

  // A busy Fomo wallet: lots of spam, one unreadable transaction, and a Fomo trade that only
  // touches the trader's USDC account (the relayer signs; the trader is not in the account list).
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const usdcAcct = randomAddress();
  rpc.getTokenAccountAddresses = async (owner) => (owner === W ? [usdcAcct] : []);
  const base = 1_790_000_000;
  const spam = Array.from({ length: 30 }, (_, i) => ({ signature: `spam${i}`, blockTime: base + 1000 + i }));
  rpc.getSignaturesForAddress = async (addr, limit) => {
    if (addr === W) assert.ok(limit >= 40, 'looks back further than 20 on the wallet itself');
    else assert.ok(limit <= 5, 'only a few slots for the USDC account (follower fees flood it)');
    return addr === usdcAcct ? [{ signature: 'FOMO1', blockTime: base + 500 }, { signature: 'BROKEN', blockTime: base + 400 }, { signature: 'ODD', blockTime: base + 300 }, { signature: 'FEE1', blockTime: base + 200 }] : spam;
  };
  const relayer = FOMO_RELAYER;
  let limitedOnce = false;
  rpc.getTransaction = async (sig) => {
    if (sig === 'BROKEN') throw new Error('Helius: Transaction version (1) is not supported');
    if (sig === 'FOMO1' && !limitedOnce) {
      limitedOnce = true; // rate limited once, then it works: the check waits and tries again
      throw Object.assign(new Error('getTransaction: rate limited by RPC'), { code: 429 });
    }
    if (sig === 'FOMO1')
      return makeTx({ keys: [relayer, usdcAcct, randomAddress()], pre: [SOL, 2039280, 0], post: [SOL - 5000, 2039280, 2039280], preTok: [tb(1, USDC, W, 100_000_000)], postTok: [tb(1, USDC, W, 50_000_000), tb(2, MINT, W, 777)] });
    if (sig === 'FEE1') {
      // Fomo pays this trader a small fee because someone else bought a token.
      return makeTx({ keys: [relayer, usdcAcct, randomAddress()], pre: [SOL, 2039280, 2039280], post: [SOL - 5000, 2039280, 2039280], preTok: [tb(1, USDC, W, 0), tb(2, USDC, 'Buyer111', 50_000_000)], postTok: [tb(1, USDC, W, 522_500), tb(2, USDC, 'Buyer111', 0), tb(3, MINT, 'Buyer111', 4000)] });
    }
    if (sig === 'ODD') {
      const tx = makeTx({ keys: [relayer, usdcAcct, randomAddress()], pre: [SOL, 2039280, 2039280], post: [SOL - 5000, 2039280, 2039280], preTok: [tb(1, USDC, 'Pda1111', 9_000_000), tb(2, USDC, 'Pda2222', 0)], postTok: [tb(1, USDC, 'Pda1111', 0), tb(2, USDC, 'Pda2222', 9_000_000)] });
      tx.meta.logMessages = ['Program DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH invoke [1]', 'Program log: hi', 'Program DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH success'];
      return tx;
    }
    // spam: a junk token arrives for free
    return makeTx({ keys: [randomAddress(), W, randomAddress()], pre: [SOL, 0, 0], post: [SOL - 5000, 0, 2039280], postTok: [tb(2, randomAddress(), W, 1)] });
  };
  const dataDir = tmpDir();
  const busy = await createToolbox({ trader, dataDir }).run('check_wallet', { address: W });
  assert.equal(busy.looked_at_transactions, 34);
  assert.equal(busy.not_trades, 32);
  assert.deepEqual(busy.not_trade_kinds, { 'got tokens for free (airdrop or spam)': 30, 'nothing changed for this wallet': 1, "fee from someone else's Fomo trade": 1 });
  assert.equal(busy.fomo_app_transactions, 3);
  assert.equal(busy.fomo_transactions_not_understood, 1, 'a fee is understood; only ODD is not');
  // A detailed report is saved, to send to whoever helps with the bot.
  const saved = JSON.parse(fs.readFileSync(busy.report_file, 'utf8'));
  assert.equal(saved.wallet, W);
  assert.deepEqual(saved.usdcAccounts, [usdcAcct]);
  const odd = saved.transactions.find((x) => x.signature === 'ODD');
  assert.equal(odd.paidBy, 'FOMO');
  assert.equal(odd.kind, 'nothing changed for this wallet');
  assert.deepEqual(odd.programs, ['DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH']);
  assert.deepEqual(odd.tokenChanges.map((c) => [c.owner, c.token, c.change]), [['Pda1111', 'USDC', -9], ['Pda2222', 'USDC', 9]]);
  const fomo1 = saved.transactions.find((x) => x.signature === 'FOMO1');
  assert.equal(fomo1.kind, 'buy');
  assert.equal(fomo1.tokenChanges[0].owner, 'THIS WALLET');
  assert.ok(saved.transactions.some((x) => x.signature === 'BROKEN' && /version/.test(x.error)));
  assert.equal(busy.could_not_read, 1);
  assert.match(busy.read_error, /version \(1\)/);
  assert.ok(limitedOnce);
  assert.equal(busy.trades_found, 1);
  assert.equal(busy.buys, 1);
  assert.equal(busy.last_trade, new Date((base + 500) * 1000).toISOString());
  assert.ok(busy.looked_back_hours > 0);
});

test('a wrong API key gives a clear error; a failing tool is reported, not thrown', async () => {
  const ai = await fakeAiServer();
  const { trader } = makeTrader();
  try {
    const bad = new AiAgent({ provider: 'claude', apiKey: ai.badKey, baseUrl: ai.url, toolbox: createToolbox({ trader }), log: quietLog });
    await assert.rejects(bad.test(), /rejected the API key/);
    await assert.rejects(bad.chat('x', 'hi'), /rejected the API key/);

    const toolbox = { definitions: TOOL_DEFINITIONS, run: async () => { throw new Error('RPC down'); } };
    const agent = new AiAgent({ provider: 'claude', apiKey: 'sk-ant-test-key-123456789', baseUrl: ai.url, toolbox, log: quietLog });
    ai.script.push(claudeToolUse('get_overview', {}), claudeText('Sorry, I could not reach the data.'));
    assert.equal((await agent.chat('x', 'status?')).text, 'Sorry, I could not reach the data.');
    assert.match(ai.requests.at(-1).body.messages.at(-1).content[0].content, /RPC down/);

    // Runaway tool loops stop.
    for (let i = 0; i < 10; i++) ai.script.push(claudeToolUse('get_overview', {}, `t${i}`));
    assert.match((await agent.chat('y', 'loop')).text, /too many steps/);
    assert.throws(() => new AiAgent({ provider: 'gpt9', apiKey: 'x', toolbox }), /Unknown AI provider/);
  } finally {
    ai.close();
  }
});

test('history trimming never separates a tool call from its result', () => {
  const turn = (i) => [
    { role: 'user', content: `q${i}` },
    { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}` }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}` }] },
    { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
  ];
  const h = Array.from({ length: 10 }, (_, i) => turn(i)).flat();
  const t = trimHistory(h, 10);
  assert.equal(typeof t[0].content, 'string', 'starts at a real user message');
  assert.ok(t.length <= 10);
  assert.equal(t.at(-1).content[0].text, 'a9');
  assert.match(systemPrompt(new Date('2026-11-21T00:00:00Z')), /2026-11-21/);
});

test('list_wallets includes each wallet\'s scorecard so the AI can compare traders', async () => {
  const { trader } = makeTrader();
  const A = randomAddress();
  await trader.addWallet(A, 'king');
  trader.state.walletStats.practice[A] = { buys: 4, sells: 3, realizedSol: 0.123456, wins: 2, losses: 1, skipped: 5 };
  const out = await createToolbox({ trader }).run('list_wallets', {});
  assert.equal(out[0].name, 'king');
  assert.deepEqual(out[0].results.practice, { buys: 4, sells: 3, realizedSol: 0.1235, wins: 2, losses: 1, skipped: 5 });
  assert.equal(out[0].results.live, null);
  assert.match(TOOL_DEFINITIONS.find((t) => t.name === 'list_wallets').description, /which wallet is best/);
});

test('chat memory survives a restart (saved to disk), stays valid after a too-long turn, and can be reset', async () => {
  const ai = await fakeAiServer();
  const { trader } = makeTrader();
  const file = `${tmpStore().file.replace(/state\.json$/, '')}ai-history.json`;
  try {
    const mk = (provider = 'claude') => new AiAgent({ provider, apiKey: 'sk-ant-test-key-123456789', baseUrl: ai.url, toolbox: createToolbox({ trader }), log: quietLog, historyFile: file });
    const a1 = mk();
    ai.script.push(claudeText('Hi Leqso!'));
    await a1.chat('app', 'my name is Leqso');
    // "Restart": a brand new agent reads the saved conversation.
    const a2 = mk();
    ai.script.push(claudeText('Your name is Leqso.'));
    await a2.chat('app', 'what is my name?');
    const sent = ai.requests.at(-1).body.messages;
    assert.equal(sent[0].content, 'my name is Leqso');
    assert.equal(sent.at(-1).content, 'what is my name?');

    // A turn that runs out of steps still ends with an assistant message, so the next turn is valid.
    for (let i = 0; i < 6; i++) ai.script.push(claudeToolUse('get_overview', {}, `t${i}`));
    assert.match((await a2.chat('app', 'loop forever')).text, /too many steps/);
    ai.script.push(claudeText('ok'));
    await a2.chat('app', 'next');
    const msgs = ai.requests.at(-1).body.messages;
    for (let i = 1; i < msgs.length; i++) assert.notEqual(msgs[i].role, msgs[i - 1].role, `messages alternate (at ${i})`);

    // Switching AI company starts fresh (different message format); reset clears it on disk.
    const g = mk('grok');
    ai.script.push(() => ({ choices: [{ message: { role: 'assistant', content: 'hey' } }] }));
    await g.chat('app', 'hello');
    assert.equal(ai.requests.at(-1).body.messages.length, 2, 'system + this message only');
    const a3 = mk();
    a3.reset('app');
    assert.equal(mk().histories.has('app'), false);
  } finally {
    ai.close();
  }
});

test('set_wallet_size: the AI can give one trader its own buy size', async () => {
  const { trader } = makeTrader();
  const A = randomAddress();
  await trader.addWallet(A, 'king');
  const box = createToolbox({ trader });
  // Step 1: the AI's change is an Approve button; your tap makes it, with the same result as before.
  const actions = [];
  const asked = await box.run('set_wallet_size', { wallet: 'KING', sol: 0.2 }, actions);
  assert.equal(asked.nothing_changed_yet, true);
  assert.equal((await box.run('list_wallets', {}))[0].buy_sol, 0.1, 'unchanged before the tap');
  assert.deepEqual(actions.map((a) => a.label), [`Buy 0.2 SOL per copied buy from king (${A})`]);
  assert.deepEqual(await box.approve(actions[0].id), { ok: true, summary: `Buy 0.2 SOL per copied buy from king (${A})`, result: { ok: true, wallet: 'king', buy_sol: 0.2, own_size: true } });
  assert.equal((await box.run('list_wallets', {}))[0].buy_sol, 0.2);
  // 500 SOL: refused at once by the hard limit (it used to be refused by the 0.001–100 range check,
  // which still applies below the hard limit: see 0.0001).
  const big = await box.run('set_wallet_size', { wallet: 'king', sol: 500 });
  assert.match(big.error, /hard limit of 0\.5 SOL/);
  assert.equal(big.refused_by_safety_rule, true);
  const tiny = [];
  await box.run('set_wallet_size', { wallet: 'king', sol: 0.0001 }, tiny);
  assert.match((await box.approve(tiny[0].id)).error, /at least 0\.001/);
  assert.match((await box.run('set_wallet_size', { wallet: 'ghost', sol: 0.1 })).error, /No copied wallet/);
  const back = [];
  await box.run('set_wallet_size', { wallet: 'king', sol: 0 }, back);
  assert.deepEqual((await box.approve(back[0].id)).result, { ok: true, wallet: 'king', buy_sol: 0.1, own_size: false });
});
