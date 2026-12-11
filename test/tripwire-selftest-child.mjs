// Child process for no-live-tripwire.test.js ONLY. It runs with its own ledger (set by that test), tries
// every forbidden route once (direct methods, signing calls, the Telegram /live CONFIRM and 💰 tap, the
// dashboard live switch), and prints which ones the tripwire caught. Fake services and practice only;
// the "funded" balance is a number in the fake RPC, not a real wallet.

import crypto, { sign as namedSign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CopyTrader } from '../src/trader.js';
import { Store } from '../src/store.js';
import { Jupiter } from '../src/jupiter.js';
import { generateKeypair, signTransaction } from '../src/wallet.js';
import { createApp } from '../src/app.js';
import { ROOT } from '../src/config.js';
import { FakeJupiter, buildUnsignedTx, tmpDir, quietLog, waitFor } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const T = globalThis[Symbol.for('alexbot.no-live-tripwire')];
const results = {};
async function attempt(name, fn) {
  const before = T.hits.length;
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  results[name] = { threw, hits: T.hits.length - before };
}

// ---- direct routes
const dir = tmpDir();
const store = new Store(path.join(dir, 'state.json'), { log: quietLog });
const trader = new CopyTrader({ store, rpc: {}, jupiter: {}, keypair: null, defaults: {}, log: quietLog });
await attempt("setMode('live')", () => trader.setMode('live'));
await attempt('reading a live mode', () => {
  store.data.mode = 'live';
  try {
    return trader.mode;
  } finally {
    store.data.mode = 'practice';
  }
});
await attempt('saving a live mode', () => {
  store.data.mode = 'live';
  try {
    store.saveNow();
  } finally {
    store.data.mode = 'practice';
  }
});
await attempt('CopyTrader.liveSwap', () => trader.liveSwap('So11111111111111111111111111111111111111112', 'X', 1n));
await attempt('Jupiter.execute', () => new Jupiter({}).execute({ signedTransaction: '', requestId: '' }));
await attempt('FakeJupiter.execute', () => new FakeJupiter().execute({}));
const kp = generateKeypair(); // creating a key is allowed; signing with it is not
await attempt('crypto.sign', () => crypto.sign(null, Buffer.alloc(1), kp.privateKey));
await attempt("import { sign } from 'node:crypto'", () => namedSign(null, Buffer.alloc(1), kp.privateKey));
await attempt('crypto.createSign', () => crypto.createSign('sha256'));
await attempt('WebCrypto subtle.sign', async () => {
  const k = await crypto.webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
  return crypto.webcrypto.subtle.sign('Ed25519', k.privateKey, new Uint8Array(1));
});
await attempt('wallet.js signTransaction', () => signTransaction(buildUnsignedTx([kp.address]).base64, kp));

// ---- the whole app: Telegram and dashboard
const world = await createFakeWorld({ token: '123456789:AAHfakeTokenFakeTokenFakeToken12' });
world.lamports = 2_000_000_000; // a number in the fake RPC, so the "enough SOL" check passes
const root = tmpDir();
fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(root, '.env.example'));
const app = await createApp({ rootDir: root, port: 0, env: world.env, log: quietLog, onQuit: () => {} });
try {
  await waitFor(() => app.ctx.bot?.tg?.polledOnce, { what: 'bot ready', timeoutMs: 15_000 });
  // R1.3: the safety lock refuses these three routes before they reach setMode (so they can't hit the
  // tripwire any more); each must show its refusal. The app's own trader is then tried directly: the
  // tripwire must still catch it there.
  const refusal = /Live mode stays off while the safety lock is active/;
  await attempt('Telegram /live CONFIRM', async () => {
    world.say('/live CONFIRM');
    await waitFor(() => world.sent.some((m) => refusal.test(m.text)), { what: 'refusal', timeoutMs: 10_000 });
  });
  await attempt('Telegram 💰 live! tap', async () => {
    const n = world.sent.filter((m) => refusal.test(m.text)).length;
    const msg = world.sent.at(-1);
    world.tap('live!', msg.id);
    await waitFor(() => world.sent.filter((m) => refusal.test(m.text)).length > n, { what: 'refusal', timeoutMs: 10_000 });
  });
  await attempt('dashboard /api/mode live', async () => {
    const r = await fetch(`${app.url}api/mode`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Alex-Bot': '1' }, body: JSON.stringify({ mode: 'live', confirm: true }) });
    const body = await r.json().catch(() => ({}));
    if (!(r.status === 400 && refusal.test(body.error ?? ''))) throw new Error(`not refused: HTTP ${r.status} ${JSON.stringify(body)}`);
  });
  await attempt("the app's trader setMode('live')", () => app.ctx.bot.trader.setMode('live'));
  results.modeAfterAll = app.ctx.bot.trader.state.mode;
} finally {
  await app.stop();
  world.close?.();
}
// ---- another copy of the bot in another folder (as v4.7.0 in the release check): its classes are
// separate from this copy's, so they are armed with armCopy before any of its code runs.
const other = tmpDir();
fs.cpSync(path.join(ROOT, 'src'), path.join(other, 'src'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(other, 'package.json'));
await T.armCopy(path.join(other, 'src'));
const url = (f) => pathToFileURL(path.join(other, 'src', f)).href;
const { CopyTrader: OtherTrader } = await import(url('trader.js'));
const { Store: OtherStore } = await import(url('store.js'));
const { Jupiter: OtherJupiter } = await import(url('jupiter.js'));
results.otherCopyIsSeparate = OtherTrader !== CopyTrader;
const ostore = new OtherStore(path.join(tmpDir(), 'state.json'), { log: quietLog });
const otrader = new OtherTrader({ store: ostore, rpc: {}, jupiter: {}, keypair: null, defaults: {}, log: quietLog });
await attempt("another copy: setMode('live')", () => otrader.setMode('live'));
await attempt('another copy: reading a live mode', () => {
  ostore.data.mode = 'live';
  try {
    return otrader.mode;
  } finally {
    ostore.data.mode = 'practice';
  }
});
await attempt('another copy: saving a live mode', () => {
  ostore.data.mode = 'live';
  try {
    ostore.saveNow();
  } finally {
    ostore.data.mode = 'practice';
  }
});
await attempt('another copy: liveSwap', () => otrader.liveSwap('So11111111111111111111111111111111111111112', 'X', 1n));
await attempt('another copy: Jupiter.execute', () => new OtherJupiter({}).execute({ signedTransaction: '', requestId: '' }));
results.armed = [...T.armed];

process.stdout.write(`SELFTEST ${JSON.stringify(results)}\n`);
