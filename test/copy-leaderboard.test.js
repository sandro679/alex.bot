// v4.11.0 leaderboard: the copied traders ranked by the bot's OWN copy results (profit in SOL, wins
// and losses, win rate). The maths lives in src/ui/leaderboard.js; it only reads the scorecards.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { ROOT } from '../src/config.js';
import { createDashboardServer, botView } from '../src/dashboard.js';
import { quietLog } from './helpers.js';
import { rankCopied, winRateText, FEW_TRADES } from '../src/ui/leaderboard.js';

const read = (...p) => fs.readFileSync(path.join(ROOT, 'src', ...p), 'utf8');
const w = (name, score, more = {}) => ({ address: `${name}-address`, name, score, open: 0, paused: false, ...more });
const sc = (realizedSol, wins, losses, more = {}) => ({ buys: wins + losses, sells: wins + losses, realizedSol, wins, losses, skipped: 0, ...more });

test('LB1: ranked by profit in SOL, not by win rate or number of trades', () => {
  const lb = rankCopied([w('manyWins', sc(-0.16, 21, 7)), w('best', sc(1.33, 11, 5)), w('oneWin', sc(0.12, 1, 0)), w('loser', sc(-0.5, 0, 4))]);
  assert.deepEqual(lb.ranked.map((r) => [r.rank, r.name]), [[1, 'best'], [2, 'oneWin'], [3, 'manyWins'], [4, 'loser']]);
  const best = lb.ranked[0];
  assert.deepEqual([best.profitSol, best.wins, best.losses, best.closed, winRateText(best)], [1.33, 11, 5, 16, '69%']);
  assert.equal(winRateText(lb.ranked[3]), '0%', 'four losses are 0%');
});

test('LB2: equal profit: win rate, then more finished coins, then name; the order never depends on the input order', () => {
  const list = [w('b', sc(0.1, 1, 1)), w('a', sc(0.1, 1, 1)), w('more', sc(0.1, 2, 2)), w('sharp', sc(0.1, 1, 0))];
  const want = ['sharp', 'more', 'a', 'b'];
  assert.deepEqual(rankCopied(list).ranked.map((r) => r.name), want);
  assert.deepEqual(rankCopied([...list].reverse()).ranked.map((r) => r.name), want);
});

test('LB3: a trader without a sale is not ranked (no fake 0 SOL or 0%); a part sale is ranked without a win rate', () => {
  const lb = rankCopied([w('new', null), w('skippedOnly', sc(0, 0, 0, { skipped: 4 })), w('holding', sc(0, 0, 0, { buys: 1 }), { open: 1 }), w('part', sc(0.05, 0, 0, { buys: 1, sells: 1 }), { open: 1 }), w('down', sc(-0.01, 0, 1))]);
  assert.deepEqual(lb.ranked.map((r) => r.name), ['part', 'down']);
  assert.equal(winRateText(lb.ranked[0]), '–');
  assert.deepEqual(lb.waiting.map((r) => r.name), ['holding', 'new', 'skippedOnly']);
  assert.equal(lb.waiting.find((r) => r.name === 'skippedOnly').skipped, 4);
});

test('LB4: the sums add up to the bot\'s total; removed traders are the difference', () => {
  const lb = rankCopied([w('a', sc(1, 3, 1)), w('b', sc(-0.25, 0, 2))], -2);
  assert.equal(lb.sumSol, 0.75);
  assert.equal(lb.otherSol, -2.75);
  assert.equal(rankCopied([]).otherSol, null, 'unknown total: no number made up');
  assert.deepEqual(rankCopied(undefined, 0).ranked, []);
});

test('LB5: few finished coins are marked; paused and open are passed on; damaged numbers never reach the sort', () => {
  const lb = rankCopied([w('few', sc(0.2, FEW_TRADES - 1, 0), { paused: true, open: 2 }), w('enough', sc(0.1, FEW_TRADES, 0)), w('bad', { sells: 1, realizedSol: NaN, wins: undefined, losses: 1 })]);
  assert.deepEqual(lb.ranked.map((r) => [r.name, r.few, r.paused, r.open]), [['few', true, true, 2], ['enough', false, false, 0], ['bad', true, false, 0]]);
  assert.ok(Number.isFinite(lb.sumSol));
});

test('LB6: display only: ranking changes nothing it is given, the module has no imports, and no trading file uses it', () => {
  const list = [w('b', sc(0.1, 1, 0)), w('a', sc(0.2, 1, 0)), w('n', null)];
  const before = JSON.stringify(list);
  rankCopied(list, 1);
  assert.equal(JSON.stringify(list), before);
  assert.doesNotMatch(read('ui', 'leaderboard.js'), /^\s*import |import\(|fetch\(/m);
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((x) => x.endsWith('.js') && x !== 'dashboard.js')) assert.doesNotMatch(read(f), /leaderboard\.js|rankCopied/, `${f} does not use it`);
  const view = read('ui', 'app.js').match(/function viewCopyLeaderboard\(\) \{[\s\S]*?\n\}\n/)[0];
  assert.doesNotMatch(view, /api\(|act\(|onclick/, 'the screen has no button and calls nothing');
});

test('LB7: the page gets the module from the dashboard', async () => {
  const server = createDashboardServer({ log: quietLog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const got = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/leaderboard.js', headers: { host: `127.0.0.1:${port}` } }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], b }));
      }).on('error', reject);
    });
    assert.equal(got.status, 200);
    assert.match(got.type, /javascript/);
    assert.match(got.b, /export function rankCopied/);
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.match(botView.toString(), /score: t\.state\.walletStats\?\.\[t\.mode\]\?\.\[address\]/, "the scorecard sent is the current mode's own");
});
