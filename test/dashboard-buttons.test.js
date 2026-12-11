// The dashboard's buttons (v4.8.0 redesign): every button leads somewhere that exists, every menu
// item opens the screen it names, a button with no action is shown disabled, and the Money panel
// shows real money as locked while the live lock is on. The click-through itself was done in a
// browser against test/long/dashboard-demo.mjs (practice only); these keep it true.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { moneyAction } from '../src/ui/money.js';
import { createDrafts } from '../src/ui/drafts.js';
import { tmpDir, quietLog, waitFor } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const read = (...p) => fs.readFileSync(path.join(ROOT, 'src', ...p), 'utf8');
const UI = read('ui', 'app.js');
const HTML = read('ui', 'index.html');
const SERVER = read('dashboard.js');
const objectAt = (src, name) => {
  const m = src.match(new RegExp(`const ${name} = (\\{[^\\n]*\\});`));
  assert.ok(m, `${name} not found`);
  return m[1];
};
const keysOf = (obj) => [...obj.matchAll(/(\w+):/g)].map((m) => m[1]);
const label = (html) => html.replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N} ]/gu, '').trim();

test('dashboard buttons: every route a button calls is served by the dashboard', () => {
  const served = new Set([...SERVER.matchAll(/(?:case |pathname === )'(\/api\/[^']+)'/g)].map((m) => m[1]));
  const called = new Set([...UI.matchAll(/api\('(\/api\/[^']+)'/g)].map((m) => m[1]));
  for (const k of UI.matchAll(/loadTiMore\('(\w+)'\)/g)) called.add(`/api/ti/${k[1]}`); // api(`/api/ti/${kind}`)
  assert.ok(called.size >= 30, `found only ${called.size} routes`);
  for (const r of called) assert.ok(served.has(r), `a button calls ${r}, which the dashboard does not serve`);
});

test('dashboard buttons: every menu item and tab opens a screen with the same name', () => {
  const titles = new Function(`return ${objectAt(UI, 'PANEL_TITLES')}`)();
  const views = keysOf(UI.match(/const views = (\{[^}]*\})/)[1]);
  const navs = [...HTML.matchAll(/<button[^>]*data-(view|panel|tab)="(\w+)"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => ({ kind: m[1], id: m[2], text: label(m[3]) }));
  assert.ok(navs.length >= 14, `found only ${navs.length} menu buttons`);
  for (const n of navs) {
    if (n.kind === 'tab') {
      assert.ok(['overview', 'chat'].includes(n.id), `tab ${n.id}`);
      continue;
    }
    assert.ok(views.includes(n.id), `"${n.text}" opens ${n.id}, which has no screen`);
    assert.equal(label(titles[n.id]), n.text, `"${n.text}" opens a screen titled "${titles[n.id]}"`);
  }
  for (const v of views) assert.ok(titles[v], `screen ${v} has no title`);
});

test('dashboard buttons: a button with no action is shown disabled', () => {
  const calls = [...UI.matchAll(/btn\(([^()]|\([^()]*\))*?,\s*null\s*(,\s*\{[^}]*\})?\)/g)].map((m) => m[0]);
  for (const c of calls) assert.match(c, /disabled: true/, `button without an action is not disabled: ${c}`);
  assert.doesNotMatch(UI, /onclick: (undefined|null)\b/);
});

/** A stand-in for an <input>: enough for the drafts to restore and record typing. */
function fakeInput(type = 'text') {
  const on = {};
  return { type, value: '', checked: false, addEventListener: (ev, fn) => (on[ev] = fn), typeIn(v) { if (type === 'checkbox') this.checked = v; else this.value = v; on[type === 'checkbox' ? 'change' : 'input']?.(); } };
}

test('panel forms: what was typed survives a redraw until it is saved (Check first, then Copy; Settings, then Save)', () => {
  const drafts = createDrafts();
  // Copy a wallet: an address and a name are typed, then "Check first" redraws the panel.
  const addr = drafts.field(fakeInput(), 'wal:address');
  const name = drafts.field(fakeInput(), 'wal:name');
  assert.equal(addr.value, '');
  addr.typeIn('AynvpDfYkBXMFZccFbgvqwP4P51DzTrCcBDMKY7CYEbC');
  name.typeIn('Test Tina');
  assert.equal(drafts.field(fakeInput(), 'wal:address').value, 'AynvpDfYkBXMFZccFbgvqwP4P51DzTrCcBDMKY7CYEbC', 'the address is gone after the redraw, so Copy fails');
  assert.equal(drafts.field(fakeInput(), 'wal:name').value, 'Test Tina');
  // Settings: the saved value shows until something is typed; a typed number and a switch survive a redraw.
  assert.equal(drafts.field(fakeInput(), 'set:BUY_SOL', '0.1').value, '0.1');
  drafts.field(fakeInput(), 'set:BUY_SOL', '0.1').typeIn('0.25');
  drafts.field(fakeInput('checkbox'), 'set:SCAM_FILTER', true).typeIn(false);
  assert.equal(drafts.field(fakeInput(), 'set:BUY_SOL', '0.1').value, '0.25');
  assert.equal(drafts.field(fakeInput('checkbox'), 'set:SCAM_FILTER', true).checked, false);
  // After Save (or Copy) the form shows what the bot has again; the other form keeps its typing.
  drafts.clear('set:');
  assert.equal(drafts.field(fakeInput(), 'set:BUY_SOL', '0.3').value, '0.3');
  assert.equal(drafts.field(fakeInput('checkbox'), 'set:SCAM_FILTER', true).checked, true);
  assert.equal(drafts.field(fakeInput(), 'wal:name').value, 'Test Tina');
  drafts.clear('wal:');
  assert.equal(drafts.field(fakeInput(), 'wal:address').value, '');
  // The dashboard uses them: the wallet form, the check field and every setting go through the drafts,
  // a copied wallet clears its form, a successful save clears the settings typing.
  for (const key of ['wal:check', 'wal:address', 'wal:name']) assert.match(UI, new RegExp(`drafts\\.field\\(h\\('input', \\{[^\\n]*\\}\\), '${key}'\\)`), `${key} is not kept`);
  assert.match(UI, /drafts\.field\(h\('input', \{ type: 'checkbox'[^\n]*\}\), `set:\$\{s\.name\}`, !!Number\(s\.value\)\)/);
  assert.match(UI, /drafts\.field\(h\('input', \{ class: 'field', type: 'number'[^\n]*\}\), `set:\$\{s\.name\}`, s\.value\)/);
  assert.match(UI, /'Now copying this wallet'\);\n\s*if \(r\) \{\n\s*drafts\.clear\('wal:address'\);\n\s*drafts\.clear\('wal:name'\);/);
  assert.match(UI, /'Settings saved'\)\) \{\n\s*settingsDirty = false;\n\s*drafts\.clear\('set:'\);/);
});

test('Money panel: with the live lock on, real money is shown locked and never offered', () => {
  assert.equal(moneyAction({ mode: 'practice', liveLock: true }), 'locked');
  assert.equal(moneyAction({ mode: 'practice', liveLock: false }), 'go-live');
  assert.equal(moneyAction({ mode: 'live', liveLock: false }), 'back-to-practice');
  assert.equal(moneyAction({ mode: 'live', liveLock: true }), 'back-to-practice', 'going back to practice is always allowed');
  assert.equal(moneyAction({ mode: 'practice' }), 'locked', 'unknown lock state: locked');
  const view = UI.slice(UI.indexOf('function viewMoney()'), UI.indexOf('async function goLive('));
  assert.match(view, /moneyAction\(\{ mode: S\.mode, liveLock: S\.safety\?\.liveLock \}\)/);
  assert.match(view, /action === 'go-live' \? btn\('💰 Switch to real money…', 'primary', goLive\)/);
});

function call(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || 'null') }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('Money panel: the balance check only reads the bot wallet (practice stays on)', async () => {
  const world = await createFakeWorld({ token: '123456789:AAHfakeTokenFakeTokenFakeToken12', ownerId: 4242 });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  world.lamports = 250_000_000;
  const app = await createApp({ rootDir: root, port: 0, env: { ...world.env }, log: quietLog, onQuit: () => {} });
  try {
    await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started' });
    const sentBefore = world.sent.length;
    const r = await call(`${app.url}api/balance`, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.balanceSol, 0.25);
    assert.equal(r.json.ok, r.json.balanceSol >= r.json.neededSol);
    assert.ok(r.json.neededSol > 0);
    assert.equal(r.json.address, app.ctx.bot.keypair.address);
    assert.doesNotMatch(JSON.stringify(r.json), /private|secret/i);
    const st = await call(`${app.url}api/state`);
    assert.equal(st.json.mode, 'practice');
    assert.equal(st.json.safety.liveLock, true);
    assert.equal(world.sent.length, sentBefore, 'nothing sent to Telegram');
  } finally {
    await app.stop();
    world.close();
  }
});
