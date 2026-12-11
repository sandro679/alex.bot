// Trader Intelligence, phase C: the seven-sheet Excel export (.xlsx written with Node built-ins only),
// its formula-injection protection, and the dashboard download. Reopened with a small reader.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { buildXlsx, safeText } from '../src/ti/xlsx.js';
import { SHEETS } from '../src/ti/export.js';
import { TraderIntel } from '../src/ti/service.js';
import { Ledger } from '../src/ti/ledger.js';
import { createDashboardServer } from '../src/dashboard.js';
import { readXlsx } from './xlsx-reader.js';
import { tmpDir, quietLog, randomAddress } from './helpers.js';

const H = 3_600_000;
const D = 24 * H;
const CUT = Date.parse('2026-12-20T20:00:00Z'); // Monday 21 Dec 00:00 Tbilisi

function writeBeats(dir, from, to) {
  const byFile = new Map();
  for (let t = from; t <= to; t += 2 * 60_000) {
    const f = path.join(dir, `ledger-${new Date(t).toISOString().slice(0, 7)}.jsonl`);
    byFile.set(f, (byFile.get(f) ?? '') + `${JSON.stringify({ k: 'beat', t })}\n`);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of byFile) fs.appendFileSync(f, text);
}

test('TX1: the workbook writer: a valid zip, sheets in order, numbers as numbers (SOL to 9 decimals), unavailable never 0, formulas never run', () => {
  const buf = buildXlsx([
    { name: 'Fees & Slippage', columns: [{ h: 'Trader' }, { h: 'Net (SOL)', t: 'sol' }, { h: 'Win rate (%)', t: 'pct' }, { h: 'Trades', t: 'int' }],
      rows: [
        ['=HYPERLINK("http://x","y")', 1.234567891, 55.5, 3],
        ['+1', null, undefined, 'new'],
        ['-2', -0.5, Number.NaN, 0],
        ['@SUM(A1)', 0, 1, 1],
        ['\tx', 1, 1, 1],
        ['\rx', 1, 1, 1],
        ['\u0001=cmd', 1, 1, 1],
        ['a <b> & "c"', 1, 1, 1],
        [true, 1, 1, 1],
      ] },
    { name: 'Second', columns: [{ h: 'Only' }], rows: [] },
  ]);
  const x = readXlsx(buf);
  assert.deepEqual(x.names, ['Fees & Slippage', 'Second']);
  assert.match(x.contentTypes, /sheet2\.xml/);
  const rows = x.sheets['Fees & Slippage'];
  assert.deepEqual(rows[0].map((c) => c.value), ['Trader', 'Net (SOL)', 'Win rate (%)', 'Trades']);
  assert.ok(rows[0].every((c) => c.type === 's' && c.style === 2), 'the header row is bold text');
  assert.deepEqual(rows[1][1], { type: 'n', value: 1.234567891, style: 1 });
  assert.match(x.styles, /numFmtId="164" formatCode="0\.000000000"/);
  assert.equal(rows[1][2].type, 'n');
  assert.equal(rows[1][3].type, 'n');
  assert.deepEqual(rows[2].slice(1).map((c) => [c.type, c.value]), [['s', 'unavailable'], ['s', 'unavailable'], ['s', 'new']]);
  assert.deepEqual(rows[3][2], { type: 's', value: 'unavailable', style: 0 }, 'NaN is unavailable, never 0');
  assert.deepEqual(rows[4][1], { type: 'n', value: 0, style: 1 }, 'a real 0 stays a number');
  assert.deepEqual(rows.slice(1, 8).map((r) => r[0].value), [`'=HYPERLINK("http://x","y")`, "'+1", "'-2", "'@SUM(A1)", "'\tx", "'\rx", "'=cmd"]);
  assert.equal(rows[8][0].value, 'a <b> & "c"');
  assert.equal(rows[9][0].value, 'yes');
  assert.ok(Object.values(x.sheets).flat(2).every((c) => c.type !== 'f'), 'no formula cells');
  for (const [name, data] of x.files) if (name.endsWith('.xml')) assert.doesNotMatch(data.toString('utf8'), /<f>|[\u0000-\u0008]/, name);
  assert.deepEqual(x.sheets.Second.map((r) => r.map((c) => c.value)), [['Only']]);
  assert.equal(safeText('ok'), 'ok');
  assert.throws(() => buildXlsx([{ name: 'bad/name', columns: [], rows: [] }]), /sheet name/);
});

test('TX2: the export has the seven sheets with observed and simulated apart, trade history in UTC and Tbilisi time, no paths or keys; saved and pruned to 12', async () => {
  const [A, B] = [randomAddress(), randomAddress()];
  const traders = [
    { wallet: A, name: '=HYPERLINK("x")', addedAt: CUT - 60 * D },
    { wallet: B, name: 'beta', addedAt: CUT - 60 * D },
  ];
  const clock = { t: CUT + 10 * 60_000 };
  const dir = path.join(tmpDir(), 'ti');
  const ti = new TraderIntel({ dir, now: () => clock.t, log: quietLog, getTraders: () => traders, getBotPositions: () => [], quote: async (m, a) => Number(a) / 1e6, isWatching: () => true });
  const L = new Ledger(dir);
  writeBeats(dir, CUT - 20 * D, clock.t);
  for (let i = 0; i < 3; i++) {
    const t = CUT - (5 - i) * D;
    L.append({ k: 'swap', t, w: A, sig: `sigA${i}`, side: 'buy', mint: `MINT${i}`, amt: '123456789012345678', sol: 1, fee: 0.000005, tip: 0.001 });
    L.append({ k: 'swap', t: t + H, w: A, sig: `sigS${i}`, side: 'sell', mint: `MINT${i}`, amt: '123456789012345678', sol: 1.3, fee: 0.000005, tip: 0 });
  }
  L.append({ k: 'bot', t: CUT - 5 * D + 60_000, w: A, side: 'buy', mint: 'MINT0', sol: 0.1, gap: 2.5, lag: 4 });
  L.append({ k: 'bot', t: CUT - 5 * D + H + 60_000, w: A, side: 'sell', mint: 'MINT0', sol: 0.12, pnl: 0.02 });
  await ti.weekly();
  const exports = path.join(dir, 'exports');
  fs.mkdirSync(exports, { recursive: true });
  for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(exports, `alex-bot-ti-2025-W${String(i).padStart(2, '0')}.xlsx`), 'old');

  const out = await ti.exportXlsx();
  assert.equal(out.name, 'alex-bot-ti-2026-W52.xlsx');
  assert.ok(fs.readFileSync(path.join(exports, out.name)).equals(out.data), 'saved under data/ti/exports');
  const kept = fs.readdirSync(exports).sort();
  assert.equal(kept.length, 12, 'the last 12 exports are kept');
  assert.ok(!kept.includes('alex-bot-ti-2025-W01.xlsx'));

  const x = readXlsx(out.data);
  assert.deepEqual(x.names, SHEETS);
  assert.deepEqual(SHEETS, ['Leaderboard', 'Weekly Results', 'Trade History', 'Risk Analysis', 'Fees & Slippage', 'Portfolio Overview', 'Alerts']);
  for (const name of SHEETS) assert.ok(x.sheets[name].length >= 1, `${name} has a header row`);
  const header = (s) => x.sheets[s][0].map((c) => c.value);
  const rowsOf = (s) => x.sheets[s].slice(1).map((r) => Object.fromEntries(header(s).map((h, i) => [h, r[i]])));
  for (const s of ['Leaderboard', 'Weekly Results', 'Fees & Slippage']) assert.ok(header(s).some((h) => /simulated/i.test(h)) && header(s).some((h) => /observed/i.test(h)), `${s}: observed and simulated apart`);

  const lead = rowsOf('Leaderboard');
  const a = lead.find((r) => r.Wallet.value === A);
  assert.equal(a.Trader.value, `'=HYPERLINK("x")`, 'a wallet name is never a formula');
  assert.equal(a.Rank.type, 'n');
  assert.equal(a['Net observed (SOL)'].type, 'n');
  assert.equal(a['Net observed (SOL)'].style, 1, 'SOL to 9 decimals');
  assert.equal(lead.find((r) => r.Wallet.value === B)['Not ranked because'].value.length > 0, true, 'a trader with no finished trade says why');

  const trades = rowsOf('Trade History');
  assert.equal(trades.filter((r) => r.Source.value === 'observed').length, 6);
  assert.equal(trades.filter((r) => /simulated/.test(r.Source.value)).length, 2);
  const first = trades.find((r) => r['Transaction ID'].value === 'sigA0');
  assert.equal(first['Time (UTC)'].value, '2026-12-15 20:00:00');
  assert.equal(first['Time (Asia/Tbilisi)'].value, '2026-12-16 00:00:00');
  assert.equal(first['Tokens (raw)'].value, '123456789012345678', 'raw token amounts are text, never rounded');
  assert.equal(first['Tip (SOL)'].value, 0.001);
  const botBuy = trades.find((r) => /simulated/.test(r.Source.value) && r.Side.value === 'buy');
  assert.equal(botBuy['Entry gap (%)'].value, 2.5);

  assert.equal(rowsOf('Weekly Results').filter((r) => r.Week.value === '2026-W51').length, 2);
  assert.ok(rowsOf('Risk Analysis').length === 2 && rowsOf('Fees & Slippage').length === 2);
  const fees = rowsOf('Fees & Slippage').find((r) => r.Wallet.value === A);
  assert.equal(fees['Simulated entry gap, median (%)'].value, 2.5);

  const all = Object.values(x.sheets).flat(2).map((c) => String(c.value));
  assert.ok(!all.some((v) => v.includes(dir) || /[A-Za-z]:\\|\.env|secret|private/i.test(v)), 'no file paths, keys or settings');
});

test('TX3: the dashboard download (POST /api/ti/export) returns the workbook as an attachment', async () => {
  const dir = path.join(tmpDir(), 'ti');
  const ti = new TraderIntel({ dir, now: () => CUT, log: quietLog, getTraders: () => [], getBotPositions: () => [], quote: null, isWatching: () => true });
  const server = createDashboardServer({ log: quietLog, bot: { trader: {}, ti } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/ti/export', headers: { host: `127.0.0.1:${port}`, 'x-alex-bot': '1', 'content-type': 'application/json' } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(res.headers['content-disposition'], /^attachment; filename="alex-bot-ti-\d{4}-W\d{2}\.xlsx"$/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(readXlsx(res.body).names, SHEETS);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
