// L21: the dashboard's chat keeps only its newest 150 entries in the page (like the copy in browser
// storage), and the page still redraws for every new entry once the list is full. Page code only:
// trading, saved data, the trade history and the Results screen are untouched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { CHAT_MAX, addToChat, loadChat, chatShown } from '../src/ui/chat-log.js';
import { createDashboardServer } from '../src/dashboard.js';
import { ROOT } from '../src/config.js';
import { quietLog } from './helpers.js';

const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
const entry = (i) => ({ t: i, type: 'event', text: `line ${i}` });

test('C1: adding 1,000 entries one by one keeps exactly the newest 150, oldest first', () => {
  assert.equal(CHAT_MAX, 150, 'the same limit as the copy in browser storage');
  const chat = [];
  for (let i = 0; i < 1000; i++) addToChat(chat, entry(i));
  assert.equal(chat.length, 150);
  assert.deepEqual(chat.map((x) => x.t), Array.from({ length: 150 }, (_, i) => 850 + i));
});

test('C2: one batch larger than the limit, and batches into a nearly full list, are trimmed correctly', () => {
  const chat = [];
  assert.equal(addToChat(chat, Array.from({ length: 400 }, (_, i) => entry(i))), 400);
  assert.deepEqual([chat.length, chat[0].t, chat.at(-1).t], [150, 250, 399]);
  const small = Array.from({ length: 149 }, (_, i) => entry(i));
  addToChat(small, [entry(149), entry(150), entry(151)]);
  assert.deepEqual([small.length, small[0].t, small.at(-1).t], [150, 2, 151]);
  const under = [entry(0)];
  addToChat(under, [entry(1), entry(2)]);
  assert.deepEqual(under.map((x) => x.t), [0, 1, 2], 'nothing removed below the limit');
});

test('C3: the redraw counter grows with every entry, also once the list is full (new trades keep showing)', () => {
  // The page's redraw check: chatSeq (all entries ever added) is part of its signature.
  const chat = [];
  let seq = 0;
  const seen = new Set();
  for (let i = 0; i < 400; i++) {
    seq += addToChat(chat, entry(i));
    const sig = JSON.stringify([seq, chat.length]);
    assert.ok(!seen.has(sig), `entry ${i}: the redraw signature changed`);
    seen.add(sig);
  }
  assert.equal(seq, 400);
  assert.equal(addToChat(chat, [entry(1), entry(2), entry(3)]), 3, 'a batch counts every entry');
  // In the page: every addition adds to chatSeq, and the signature uses it.
  const sigFn = UI.slice(UI.indexOf('function transcriptSignature() {'), UI.indexOf('function renderTranscript('));
  assert.match(sigFn, /\bchatSeq\b/, 'the redraw signature uses the counter, not only the length');
  const adds = UI.match(/addToChat\(chat,/g) ?? [];
  assert.equal(adds.length, 4, 'messages, trades, skips and (v4.9.5) the bot\'s notices');
  assert.equal((UI.match(/chatSeq \+= addToChat\(chat,/g) ?? []).length, adds.length, 'every addition is counted');
});

test('C4: browser storage keeps at most 150; an oversized or broken stored list is trimmed when loaded', () => {
  const stored = Array.from({ length: 900 }, (_, i) => entry(i));
  const loaded = loadChat(stored);
  assert.deepEqual([loaded.length, loaded[0].t, loaded.at(-1).t], [150, 750, 899]);
  assert.equal(stored.length, 900, 'the stored value itself is not changed');
  assert.deepEqual(loadChat(null), []);
  assert.deepEqual(loadChat({ not: 'a list' }), []);
  assert.deepEqual(loadChat([entry(1)]).map((x) => x.t), [1]);
  assert.match(UI, /let chat = loadChat\(store\.get\('alexbot\.chat\.v2', \[\]\)\);/);
  assert.match(UI, /store\.set\('alexbot\.chat\.v2', chat\.slice\(-CHAT_MAX\)\);/);
});

test('C5 (source): every addition to the chat goes through addToChat; nothing else changes the list', () => {
  assert.equal((UI.match(/\bchat\.(push|unshift|splice)\(/g) ?? []).length, 0, 'no direct changes to the chat list');
  assert.equal((UI.match(/\bchat = /g) ?? []).length, 1, 'the list is only set when the page loads');
  assert.equal((UI.match(/\bchat\[/g) ?? []).length, 0, 'no entry is changed by position');
});

test('C6: the dashboard serves every module the page imports (a missing one would break the whole page)', async () => {
  const imports = [...UI.matchAll(/from '\.\/([\w-]+\.js)'/g)].map((m) => m[1]);
  assert.ok(imports.includes('chat-log.js') && imports.includes('sell-status.js'));
  const server = createDashboardServer({ log: quietLog });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    for (const f of ['app.js', ...imports]) {
      const r = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: `/${f}`, headers: { host: `127.0.0.1:${port}` } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
        }).on('error', reject);
      });
      assert.equal(r.status, 200, f);
      assert.match(r.type, /^text\/javascript/, f);
      assert.equal(r.body, fs.readFileSync(path.join(ROOT, 'src', 'ui', f), 'utf8'), f);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('C7 (source): the fix is page-only (no trading, saving or history code changed by it)', () => {
  const mod = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'chat-log.js'), 'utf8');
  assert.doesNotMatch(mod, /^\s*import\b|fetch\(|localStorage|\.history\b|\bstate\./m, 'a pure list helper');
  for (const f of ['trader.js', 'store.js', 'commands.js', 'index.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'src', f), 'utf8'), /chat-log/, `${f} doesn't use it`);
  }
});

test('C8: the chat is on screen only on the Chat tab, or during setup (where the setup steps use it)', () => {
  assert.equal(chatShown({ setupDone: true, tab: 'chat' }), true);
  assert.equal(chatShown({ setupDone: true, tab: 'overview' }), false);
  assert.equal(chatShown({ setupDone: false, tab: 'overview' }), true, 'setup is shown in the chat area');
  assert.equal(chatShown({ setupDone: false, tab: 'chat' }), true);
  // The same rule the page uses to show the tabs (renderTabs: setup → chat, else the chosen tab).
  assert.match(UI, /const t = done \? tab : 'chat';/);
});

test('C9 (source, option A): nothing is built while the chat is off screen; opening Chat draws it in full; it updates while open', () => {
  const body = UI.slice(UI.indexOf('function renderTranscript('), UI.indexOf('function renderComposer('));
  const gate = body.indexOf('if (!chatShown({ setupDone: S.setupDone, tab })) {');
  assert.ok(gate > 0, 'renderTranscript checks first whether the chat is on screen');
  assert.ok(gate < body.indexOf('transcriptSignature()') && gate < body.indexOf('fill(inner, nodes)'), 'before anything is built');
  const offScreen = body.slice(gate, body.indexOf('}', body.indexOf('return;', gate)) + 1);
  assert.match(offScreen, /if \(inner\.firstChild\) fill\(inner\);/, 'the hidden copy is emptied');
  assert.match(offScreen, /lastSig = null;/, 'so the next time it is shown it is drawn in full');
  assert.match(offScreen, /return;/);
  assert.doesNotMatch(offScreen, /chat\b(?!Shown)/, 'the entries themselves are kept (only the page copy is emptied)');
  const setTab = UI.slice(UI.indexOf('function setTab('), UI.indexOf('function renderTabs('));
  assert.match(setTab, /if \(tab === 'chat'\) \{\n\s+renderTranscript\(true, true\);/, 'opening Chat draws every kept entry at once');
  assert.match(setTab, /\} else \{\n\s+renderTranscript\(\);/, 'leaving Chat empties it');
  assert.match(UI, /if \(tab === 'chat' \|\| !S\.setupDone\) \{\n\s+renderTranscript\(\);/, 'each refresh redraws it while it is open (live updates)');
});

test('C10: entries added while the chat is closed are kept and shown (newest 150) when it opens', () => {
  // The page keeps adding to its list while the chat is closed (only drawing stops), so opening
  // Chat draws exactly the newest CHAT_MAX entries, including those added meanwhile.
  const chat = [];
  let seq = 0;
  for (let i = 0; i < 120; i++) seq += addToChat(chat, entry(i)); // seen on the Chat tab
  for (let i = 120; i < 300; i++) seq += addToChat(chat, entry(i)); // added while on Overview
  assert.deepEqual([chat.length, chat[0].t, chat.at(-1).t, seq], [150, 150, 299, 300]);
  for (const fn of ['function push(', "type: 'trade', trade: tr", 'for (const k of freshSkips)']) {
    const at = UI.indexOf(fn);
    assert.ok(at > 0, fn);
    assert.doesNotMatch(UI.slice(at - 300, at), /chatShown/, `${fn}: adding to the list does not depend on the tab`);
  }
});
