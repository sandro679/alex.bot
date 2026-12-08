// S (approved 7 Dec): setup requests are refused outside first-run setup, in three independent
// layers (the dashboard gate, the finishSetup gate, the helper lock). And W1–W4: the recovery and
// safe-stop wording. Everything runs against the fake services, under the no-live tripwire.
//
// "No requests" means the fake services received nothing at all in the counting window: it opens
// after the safe-stop notice was delivered and 1 s passed with no request, and closes 3 s after
// the last attempt (longer than the helper's 3 s retry wait, so a late loop would be caught).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { SETUP_REFUSED, setupGate, reviewLabel } from '../src/dashboard.js';
import { ROOT } from '../src/config.js';
import { acquireFolderLock } from '../src/instance-lock.js';
import { LIVE_LOCK } from '../src/wallet-identity.js';
import { createFakeWorld } from './fakeworld.js';
import { tmpDir, waitFor } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';
const OWNER = 4242;
// Values typed into the refused attempts. None of them may reach a service, the helper's memory,
// an answer or the log.
const OTHER_TOKEN = '987654321:AAHotherTokenOtherTokenOther99';
const JUNK = 'junk-value-QQQ-not-a-token';
const HELIUS_TRY = 'helius-attempt-key-7777777';
const JUPITER_TRY = 'jupiter-attempt-key-8888888';
const TYPED = [OTHER_TOKEN, JUNK, HELIUS_TRY, JUPITER_TRY];

const ATTEMPTS = [
  ['/api/setup/telegram', { token: TOKEN }],
  ['/api/setup/telegram', { token: OTHER_TOKEN }],
  ['/api/setup/telegram', { token: JUNK }],
  ['/api/setup/owner', { id: String(OWNER) }],
  ['/api/setup/helius', { key: HELIUS_TRY }],
  ['/api/setup/jupiter', { key: JUPITER_TRY }],
  ['/api/setup/jupiter', { skip: true }],
  ['/api/setup/finish', {}],
];

function request(base, rawPath, { method = 'POST', body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method, headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, text: data, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const sha = (f) => (fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null);
const helperMemory = (h) => JSON.stringify({ s: h.s, capturing: h.capturing, offset: h.offset, tg: !!h.tg, greeted: [...h.greeted], locked: h.locked });

function envText(world, extra = '') {
  return `${Object.entries(world.env).map(([k, v]) => `${k}=${v}`).join('\n')}\nHELIUS_API_KEY=helius-key-in-env-1\nJUPITER_API_KEY=jupiter-key-in-env-1\n${extra}`;
}

/** A configured app folder (a complete .env); `prepare(dataDir)` sets up the data folder. */
async function configuredApp({ prepare = () => {}, extraEnv = '', world: given } = {}) {
  const world = given ?? (await createFakeWorld({ token: TOKEN, ownerId: OWNER }));
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  fs.writeFileSync(path.join(root, '.env'), envText(world, extraEnv));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  await prepare(data, root);
  const logs = [];
  const log = { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };
  const rpcUrlForKey = (key) => `http://${world.base}/rpc?api-key=${key}`;
  const app = await createApp({ rootDir: root, port: 0, env: {}, log, rpcUrlForKey, onQuit: () => {} });
  return { world, root, data, app, logs };
}

/** Waits until the fake services had no request for 1 s; returns where the counting window starts. */
async function quiet(world) {
  for (let i = 0; i < 15; i++) {
    const n = world.requests.length;
    await sleep(1000);
    if (world.requests.length === n) return n;
  }
  throw new Error(`the fake services never went quiet: ${JSON.stringify(world.requests.slice(-5))}`);
}

/**
 * Sends every setup call over HTTP and checks the full G1 assertions. `strictQuiet`: no request at
 * all may reach the fake services (the bot isn't running). Otherwise (the bot runs and polls), no
 * request may be a setup call or carry a typed value.
 */
async function assertSetupRefused(env, { strictQuiet = true } = {}) {
  const { world, root, app, logs } = env;
  const h = app.ctx.setup;
  const memBefore = helperMemory(h);
  const envBefore = sha(path.join(root, '.env'));
  const listBefore = fs.readdirSync(root).sort();
  const start = strictQuiet ? await quiet(world) : world.requests.length;
  const answers = [];
  for (const [p, body] of ATTEMPTS) {
    const r = await request(app.url, p, { body });
    answers.push(r.text);
    assert.equal(r.status, 409, `${p} ${JSON.stringify(body).slice(0, 20)} is refused`);
    assert.equal(r.json?.error, SETUP_REFUSED);
  }
  await sleep(3000);
  const seen = world.requests.slice(start);
  if (strictQuiet) assert.deepEqual(seen, [], 'no request reached Telegram, Helius or Jupiter');
  else {
    const setupLike = seen.filter((r) => /getMe/.test(r.url) || TYPED.some((v) => r.url.includes(encodeURIComponent(v)) || r.url.includes(v) || r.apiKey === v) || r.url.includes('/rpc?api-key='));
    assert.deepEqual(setupLike, [], 'no setup request and no typed value reached a service');
  }
  assert.equal(helperMemory(h), memBefore, "the helper's memory is unchanged");
  assert.equal(h.capturing, false, 'the message loop is not running');
  assert.ok(h.locked, 'the helper is locked');
  const where = { helper: helperMemory(h), answers: answers.join('\n'), log: logs.join('\n') };
  for (const v of TYPED) for (const [k, text] of Object.entries(where)) assert.ok(!text.includes(v), `a typed value is not kept or repeated (${k})`);
  assert.equal(sha(path.join(root, '.env')), envBefore, '.env is byte-identical');
  assert.deepEqual(fs.readdirSync(root).sort(), listBefore, 'no temporary .env files');
  assert.ok(logs.some((l) => /a setup request was refused \(api\/setup\/[a-z]+; [a-z-]+\)/.test(l)), 'the refusal is logged (route and reason only)');
}

async function closeAll(env) {
  await env.app.stop().catch(() => {});
  env.world.close();
}

const safeStopNotice = (world) => waitFor(() => world.sent.some((m) => /stopped safely/.test(m.text)), { what: 'safe-stop notice', timeoutMs: 8000 });

// ------------------------------------------------------------------ refused states

test('G1: safe stop (damaged state.json): every setup call → 409, no request, nothing kept, .env byte-identical', async () => {
  const env = await configuredApp({ prepare: (d) => fs.writeFileSync(path.join(d, 'state.json'), '{"version":1,"positions":') });
  try {
    assert.equal(env.app.ctx.safeStop?.reason, 'unreadable');
    await safeStopNotice(env.world);
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: false, reason: 'safe-stop' });
    await assertSetupRefused(env);
  } finally {
    await closeAll(env);
  }
});

test('G2: safe stop (state.json missing, backups exist): the same', async () => {
  const env = await configuredApp({
    prepare: (d) => {
      fs.mkdirSync(path.join(d, 'backups'));
      fs.writeFileSync(path.join(d, 'backups', 'state-2026-11-29.json'), JSON.stringify({ version: 1, mode: 'practice', positions: { live: {}, practice: {} } }));
    },
  });
  try {
    assert.equal(env.app.ctx.safeStop?.reason, 'missing');
    await safeStopNotice(env.world);
    await assertSetupRefused(env);
  } finally {
    await closeAll(env);
  }
});

test('G3: safe stop with read-only recovery (the copy failed): the same', async () => {
  const env = await configuredApp({
    prepare: (d) => {
      fs.writeFileSync(path.join(d, 'state.json'), '{broken');
      fs.writeFileSync(path.join(d, 'preserved'), 'a file where the folder should be');
    },
  });
  try {
    assert.equal(env.app.ctx.recovery?.readOnly, true);
    await safeStopNotice(env.world);
    await assertSetupRefused(env);
  } finally {
    await closeAll(env);
  }
});

test('G4: folder-lock refusal (another copy holds the data folder): the same', async () => {
  let held = null;
  const env = await configuredApp({ prepare: async (d) => (held = await acquireFolderLock(d, { version: 'other copy', log: { info() {}, warn() {}, error() {} } })) });
  try {
    assert.equal(env.app.ctx.lockRefused?.reason, 'folder-in-use');
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: false, reason: 'lock-refused' });
    await assertSetupRefused(env);
  } finally {
    await closeAll(env);
    await held?.release();
  }
});

test('G5: wallet-lock refusal (another folder runs the same bot wallet): the same', async () => {
  const first = await configuredApp();
  try {
    await waitFor(() => first.app.ctx.bot?.tg.polledOnce, { what: 'first copy running' });
    const wallet = path.join(first.root, 'bot-wallet.json');
    const env = await configuredApp({ extraEnv: `WALLET_FILE=${wallet}\n` });
    try {
      assert.equal(env.app.ctx.lockRefused?.reason, 'wallet-in-use');
      await assertSetupRefused(env);
    } finally {
      await closeAll(env);
    }
  } finally {
    await closeAll(first);
  }
});

test('G6: the bot running normally (gap 4): every setup call → 409; no setup request and no typed value reaches a service', async () => {
  const env = await configuredApp();
  try {
    await waitFor(() => env.app.ctx.bot?.tg.polledOnce, { what: 'bot running' });
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: false, reason: 'running' });
    // Set up already: even with no bot object at all, the answer is still no (fails closed).
    assert.equal(env.app.ctx.firstRun, false);
    const bot = env.app.ctx.bot;
    env.app.ctx.bot = null;
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: false, reason: 'configured' });
    env.app.ctx.bot = bot;
    // The running bot polls Telegram and Solana by itself; those requests are its own.
    await assertSetupRefused(env, { strictQuiet: false });
  } finally {
    await closeAll(env);
  }
});

test('G7: bypass attempts during a safe stop (slashes, case, escapes, query, other methods) are refused or not found, with no request and no change', async () => {
  const env = await configuredApp({ prepare: (d) => fs.writeFileSync(path.join(d, 'state.json'), '{broken') });
  try {
    await safeStopNotice(env.world);
    const before = [helperMemory(env.app.ctx.setup), sha(path.join(env.root, '.env'))];
    const start = await quiet(env.world);
    const paths = ['/api/setup/telegram/', '//api/setup/telegram', '/API/SETUP/TELEGRAM', '/api/setup/%74elegram', '/api/setup/telegram?x=1', '/api%2Fsetup/telegram', '/api/%2573etup/finish', '/api/setup/finish#x', '/%E0%A4%A', '/api/./setup/telegram', '/api/%2e/setup/helius', '/api/x/../setup/finish', '/api/%2E%2E/api/setup/owner', '/api/setup//../telegram', '/api/setup/\\../telegram', '/api/setup//%2e%2e/finish', '/api/setup/x//../../helius'];
    for (const p of paths) {
      const r = await request(env.app.url, p, { body: { token: OTHER_TOKEN, key: HELIUS_TRY } });
      assert.ok([404, 409].includes(r.status), `${p}: ${r.status}`);
      if (r.status === 409) assert.equal(r.json?.error, SETUP_REFUSED, `${p}: refused by the gate itself (layer 1)`);
    }
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await request(env.app.url, '/api/setup/telegram', { method, body: method === 'GET' ? undefined : { token: OTHER_TOKEN } });
      assert.ok([404, 409].includes(r.status), `${method}: ${r.status}`);
    }
    await sleep(3000);
    assert.deepEqual(env.world.requests.slice(start), []);
    assert.deepEqual([helperMemory(env.app.ctx.setup), sha(path.join(env.root, '.env'))], before);
  } finally {
    await closeAll(env);
  }
});

test('G7b: the gate itself: every spelling of a setup path is caught; other paths pass; it fails closed', () => {
  const no = { setupAllowed: () => ({ ok: false, reason: 'safe-stop' }) };
  const yes = { setupAllowed: () => ({ ok: true }) };
  for (const u of ['/api/setup/telegram', '/api/setup', '/api/setup/', '//api//setup/owner', '/API/Setup/HELIUS', '/api/setup/%6Aupiter', '/api%2fsetup/finish', '/api/%2573etup/finish', '\\api\\setup\\finish', '/api/setup/finish?a=1', '/%E0%A4%A', '/api/./setup/telegram', '/api/%2e/setup/helius', '/api/x/../setup/finish', '/x/../api/setup', '/api/%2e%2e/api/setup/owner', '/api/setup//../telegram', '/api/setup/\\../telegram', '/api/setup//%2e%2e/finish', '/api/setup/x//../../helius']) {
    assert.ok(setupGate(no, u), `${u} is refused`);
    assert.equal(setupGate(yes, u), null, `${u} is allowed in first-run setup`);
  }
  for (const u of ['/', '/app.js', '/api/state', '/api/recovery', '/api/recovery/restore', '/api/setupx', '/api/sell', '/api/setup/../state', '/api/ai/setup']) assert.equal(setupGate(no, u), null, `${u} is not a setup path`);
  assert.ok(setupGate({}, '/api/setup/telegram'), 'no setupAllowed: refused');
});

test('G8: internal bypass attempts: forced "ready" flags, a direct finishSetup and direct helper calls are all refused; no request; .env unchanged', async () => {
  const env = await configuredApp({ prepare: (d) => fs.writeFileSync(path.join(d, 'state.json'), '{broken') });
  try {
    await safeStopNotice(env.world);
    const h = env.app.ctx.setup;
    const envBefore = sha(path.join(env.root, '.env'));
    const start = await quiet(env.world);
    Object.assign(h.s, { telegramOk: true, ownerId: String(OWNER), heliusOk: true, jupiterOk: true });
    assert.equal(h.ready(), true, 'forced ready');
    assert.equal((await request(env.app.url, '/api/setup/finish', { body: {} })).status, 409);
    await assert.rejects(env.app.ctx.finishSetup(), (e) => e.status === 409 && /Nothing was written/.test(e.message));
    const before = helperMemory(h);
    await assert.rejects(h.checkTelegram(OTHER_TOKEN), (e) => e.status === 409);
    await assert.rejects(h.checkHelius(HELIUS_TRY), (e) => e.status === 409);
    await assert.rejects(h.checkJupiter(JUPITER_TRY), (e) => e.status === 409);
    await assert.rejects(h.resume(), (e) => e.status === 409);
    assert.throws(() => h.confirmOwner(String(OWNER)), (e) => e.status === 409);
    assert.throws(() => h.skipJupiter(), (e) => e.status === 409);
    h.startCapture();
    assert.equal(h.capturing, false, 'the loop does not start');
    assert.equal(helperMemory(h), before, 'nothing changed in the helper');
    await sleep(3000);
    assert.deepEqual(env.world.requests.slice(start), []);
    assert.equal(sha(path.join(env.root, '.env')), envBefore);
  } finally {
    await closeAll(env);
  }
});

test('G8b: a helper locked while a check is waiting for the service keeps nothing from the answer', async () => {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL };
  const app = await createApp({ rootDir: root, port: 0, env, log: { info() {}, warn() {}, error() {} }, rpcUrlForKey: (k) => `http://${world.base}/rpc?api-key=${k}`, onQuit: () => {} });
  try {
    const h = app.ctx.setup;
    Object.assign(h.s, { telegramToken: OTHER_TOKEN, ownerId: String(OWNER), ownerName: 'Alex' }); // a confirmed owner, another token typed next
    let release;
    world.intercept = async (area, method) => (area === 'telegram' && method === 'getMe' ? new Promise((r) => (release = () => r(undefined))) : undefined);
    const pending = h.checkTelegram(TOKEN);
    await waitFor(() => release, { what: 'getMe waiting' });
    const sBefore = JSON.stringify(h.s);
    h.lock('test');
    release();
    await assert.rejects(pending, (e) => e.status === 409);
    assert.equal(h.s.telegramOk, false);
    assert.equal(h.capturing, false);
    assert.equal(JSON.stringify(h.s), sBefore, 'the answer was not kept, and the owner was not cleared');
    assert.equal(h.s.ownerId, String(OWNER));
  } finally {
    await app.stop();
    world.close();
  }
});

// ------------------------------------------------------------------ first run still works

async function firstRunApp({ prepare = () => {} } = {}) {
  const world = await createFakeWorld({ token: TOKEN, ownerId: OWNER });
  const root = tmpDir();
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  prepare(data);
  const logs = [];
  const log = { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };
  const env = { TELEGRAM_API_BASE: world.env.TELEGRAM_API_BASE, JUPITER_BASE_URL: world.env.JUPITER_BASE_URL, RPC_URL: world.env.RPC_URL, WS_URL: world.env.WS_URL };
  const app = await createApp({ rootDir: root, port: 0, env, log, rpcUrlForKey: (k) => `http://${world.base}/rpc?api-key=${k}`, onQuit: () => {} });
  return { world, root, data, app, logs };
}

async function setupFlow({ world, app }) {
  const post = async (p, body) => {
    const r = await request(app.url, p, { body });
    assert.equal(r.status, 200, `${p}: ${r.text}`);
    return r.json;
  };
  await post('/api/setup/telegram', { token: TOKEN });
  world.say('hi', OWNER, { first_name: 'Alex', username: 'alexg' });
  await waitFor(() => app.ctx.setup.s.candidate, { what: 'candidate' });
  await post('/api/setup/owner', { id: String(OWNER) });
  await post('/api/setup/helius', { key: 'good-helius-key-123' });
  await post('/api/setup/jupiter', { key: 'jup-key-1' });
  return post;
}

test('G9: normal first run: setup works as before; once the bot runs, setup is refused (G6)', async () => {
  const env = await firstRunApp();
  try {
    assert.equal(env.app.ctx.firstRun, true);
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: true });
    assert.equal(env.app.ctx.setup.locked, null);
    const post = await setupFlow(env);
    await post('/api/setup/finish', {});
    await waitFor(() => env.app.ctx.bot?.tg.polledOnce, { what: 'bot running' });
    assert.equal(env.app.ctx.firstRun, false);
    assert.equal(env.app.ctx.setup.locked, 'configured');
    await assertSetupRefused(env, { strictQuiet: false });
  } finally {
    await closeAll(env);
  }
});

test('G10: first run, finish with values that fail validation: setup stays usable (no lock-out)', async () => {
  const env = await firstRunApp();
  try {
    const h = env.app.ctx.setup;
    Object.assign(h.s, { telegramOk: true, ownerId: String(OWNER), heliusOk: true, jupiterSkipped: true }); // no token: invalid
    const r = await request(env.app.url, '/api/setup/finish', { body: {} });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /TELEGRAM_BOT_TOKEN is empty/);
    assert.equal(env.app.ctx.firstRun, true);
    assert.equal(h.locked, null);
    assert.deepEqual(env.app.ctx.setupAllowed(), { ok: true });
    assert.equal((await request(env.app.url, '/api/setup/telegram', { body: { token: TOKEN } })).status, 200, 'setup can be corrected');
  } finally {
    await closeAll(env);
  }
});

test('G10b: two finish requests at once: exactly one writes .env and starts the bot; the other (and any setup call meanwhile) is refused', async () => {
  const env = await firstRunApp();
  try {
    await setupFlow(env);
    let writes = 0;
    const envFile = path.join(env.root, '.env');
    const watcher = fs.watch(env.root, (ev, f) => f === '.env' && writes++);
    const [a, b, c] = await Promise.all([
      request(env.app.url, '/api/setup/finish', { body: {} }),
      request(env.app.url, '/api/setup/finish', { body: {} }),
      request(env.app.url, '/api/setup/telegram', { body: { token: OTHER_TOKEN } }),
    ]);
    watcher.close();
    assert.deepEqual([a.status, b.status].sort(), [200, 409], 'one finish, one refused');
    assert.equal(c.status, 409, 'a token typed meanwhile is refused');
    await waitFor(() => env.app.ctx.bot?.tg.polledOnce, { what: 'bot running' });
    assert.equal(env.app.ctx.lockRefused ?? null, null, 'started once (no second start hitting the folder lock)');
    assert.ok(!fs.readFileSync(envFile, 'utf8').includes(OTHER_TOKEN));
    assert.ok(writes >= 1);
  } finally {
    await closeAll(env);
  }
});

test('G11: first run whose start ends in a safe stop: from then on, setup is refused (G1 assertions)', async () => {
  const env = await firstRunApp({ prepare: (d) => fs.writeFileSync(path.join(d, 'state.json'), '{broken') });
  try {
    const post = await setupFlow(env);
    await post('/api/setup/finish', {});
    assert.equal(env.app.ctx.safeStop?.reason, 'unreadable');
    await safeStopNotice(env.world);
    assert.equal(env.app.ctx.firstRun, false);
    await assertSetupRefused(env);
  } finally {
    await closeAll(env);
  }
});

test('G12: LIVE_LOCK stays on', () => {
  assert.equal(LIVE_LOCK, true);
});

// ------------------------------------------------------------------ W1 and W3 (the page)

const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');

test('W1 (source): the recovery screen says "damaged and could not be copied" for a read-only recovery, "missing" only otherwise', () => {
  const body = UI.slice(UI.indexOf('function recoveryMsg('), UI.indexOf('async function restoreCandidateUi('));
  assert.match(body, /recoveryList\.preserved\s*\?\s*`The damaged state\.json was copied/);
  assert.match(body, /: recoveryList\.readOnly\s*\?\s*'state\.json is damaged and could not be copied first, so it was left exactly as it is\.'\s*: 'state\.json is missing\.'/);
});

test('W3 (source): during a safe stop the header says "Stopped safely · recovery needed" and the box is disabled with the recovery hint', () => {
  const presence = UI.slice(UI.indexOf('function presence('), UI.indexOf('function presence(') + 600);
  assert.ok(presence.indexOf("'Stopped safely · recovery needed'") < presence.indexOf('Setting up · step'), 'checked before the setup header');
  const composer = UI.slice(UI.indexOf('function renderComposer('), UI.indexOf('function renderComposer(') + 1500);
  const branch = composer.slice(composer.indexOf('if (!S.setupDone && (S.safeStop || S.lockRefused)) {'), composer.indexOf('} else if (!S.setupDone) {'));
  assert.ok(branch.length > 0, 'the safe-stop branch comes before the setup steps');
  assert.match(branch, /enabled = false;/);
  assert.match(branch, /'Recovery first: choose a backup above \(or restore one by hand\)\.'/);
});

test('W4: the review line matches what was compared: practice only, or live with the chain', () => {
  const practiceOnly = 'These positions are practice (paper) only: there is nothing on the chain to compare. Nothing here creates positions or trades.';
  const withLive = 'Live positions are compared with the actual wallet balances read from the chain. Practice positions are paper only. Nothing here creates positions or trades.';
  assert.equal(reviewLabel([{ mode: 'practice' }, { mode: 'practice' }]), practiceOnly);
  assert.equal(reviewLabel([]), practiceOnly);
  assert.equal(reviewLabel([{ mode: 'practice' }, { mode: 'live' }]), withLive);
  assert.equal(reviewLabel([{ mode: 'live' }]), withLive);
});
