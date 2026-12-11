// The no-live tripwire (R1). Loaded first into EVERY test process by test/run.mjs (through
// NODE_OPTIONS, so child processes get it too). Never loaded by the bot itself.
//
// Rule: no test may switch the running bot into live mode, sign anything, or execute a trade, even
// with fake services or throwaway keys. Each route below is replaced by a tripwire that
//   1. writes a "hit" record to the run's ledger file (synchronously, so a crash can't lose it),
//   2. marks this process as failed (exit code 1), and
//   3. throws.
// Code under test may catch the throw (liveSwap does, for example), but the ledger record and the
// exit code stay, and test/run.mjs fails the whole run if the ledger has any hit.
//
// Routes covered: CopyTrader setMode('live'), reading a live mode through CopyTrader.mode, saving a
// live mode (Store.saveNow), CopyTrader.liveSwap (the only way the bot signs and sends), the real
// Jupiter execute, the fake Jupiter execute in test helpers, and every signing call Node offers
// (crypto.sign, crypto.createSign / Sign#sign, WebCrypto subtle.sign).
// Another copy of the bot in another folder (the release check runs v4.7.0 that way) gets the same
// class tripwires through state.armCopy(itsSrcFolder), before any of its code runs.
//
// Tests that need a live code path use recording stand-ins attached to their own objects
// (trader.liveSwap = recorder). The three signTransaction unit tests use withSignStandIn(), which
// routes crypto.sign to a recorder that returns fixed bytes: nothing is ever really signed.

import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CopyTrader } from '../src/trader.js';
import { Store } from '../src/store.js';
import { Jupiter } from '../src/jupiter.js';

const KEY = Symbol.for('alexbot.no-live-tripwire');

if (!globalThis[KEY]) {
  const ledger = process.env.ALEX_TRIPWIRE_LEDGER || null;
  const state = { ledger, hits: [], standInUses: 0, signStandIn: null };
  globalThis[KEY] = state;

  const write = (rec) => {
    if (!ledger) return;
    try {
      fs.appendFileSync(ledger, `${JSON.stringify(rec)}\n`);
    } catch (e) {
      // Can't write the ledger: fail this process so the run can't pass silently.
      process.exitCode = 1;
      process.stderr.write(`TRIPWIRE: could not write the ledger (${e.message})\n`);
    }
  };

  /** Records a hit and returns the error to throw. */
  state.hit = (what) => {
    const stack = (new Error().stack ?? '').split('\n').slice(3, 9).map((l) => l.trim()).join(' | ');
    const rec = { kind: 'hit', what, pid: process.pid, at: Date.now(), script: process.argv[1] ?? '', stack };
    state.hits.push(rec);
    write(rec);
    process.exitCode = 1;
    process.stderr.write(`\nTRIPWIRE HIT: ${what}\n  ${stack}\n`);
    return new Error(`TRIPWIRE: ${what} is not allowed in tests (no live mode, no signing, no execution)`);
  };

  /** For the signTransaction unit tests only: crypto.sign calls `recorder` (which must not sign) while fn runs. */
  state.withSignStandIn = (recorder, fn) => {
    if (typeof recorder !== 'function') throw new Error('withSignStandIn needs a recorder function');
    state.signStandIn = recorder;
    try {
      return fn();
    } finally {
      state.signStandIn = null;
    }
  };

  write({ kind: 'loaded', pid: process.pid, at: Date.now(), script: process.argv[1] ?? '' });
  process.on('exit', () => {
    if (state.hits.length) {
      process.exitCode = 1;
      process.stderr.write(`\nTRIPWIRE: ${state.hits.length} forbidden call(s) in this process: ${state.hits.map((h) => h.what).join('; ')}\n`);
    }
  });

  // ---- live mode and execution, on a copy's classes. This copy's own are armed below; another copy of
  // the bot in another folder (the release check runs v4.7.0 that way) has separate classes and is armed
  // with state.armCopy(itsSrcFolder) before any of its code runs.
  state.armed = new Set();
  state.armClasses = ({ CopyTrader, Store, Jupiter }) => {
    const realSetMode = CopyTrader.prototype.setMode;
    CopyTrader.prototype.setMode = function setMode(mode) {
      if (mode === 'live') throw state.hit("CopyTrader.setMode('live')");
      return realSetMode.call(this, mode);
    };
    Object.defineProperty(CopyTrader.prototype, 'mode', {
      configurable: true,
      get() {
        const m = this.state.mode;
        if (m === 'live') throw state.hit('the trader read a live mode (state.mode is "live")');
        return m;
      },
    });
    const realSaveNow = Store.prototype.saveNow;
    Store.prototype.saveNow = function saveNow(...args) {
      if (this.data?.mode === 'live') throw state.hit('saving state with mode "live"');
      return realSaveNow.apply(this, args);
    };

    CopyTrader.prototype.liveSwap = async function liveSwap() {
      throw state.hit('the real CopyTrader.liveSwap (signing and sending a trade)');
    };
    Jupiter.prototype.execute = async function execute() {
      throw state.hit('the real Jupiter execute');
    };
  };
  state.armClasses({ CopyTrader, Store, Jupiter });
  state.armCopy = async (srcDir) => {
    const load = (f) => import(pathToFileURL(path.join(srcDir, f)).href);
    const [{ CopyTrader: C }, { Store: S }, { Jupiter: J }] = await Promise.all([load('trader.js'), load('store.js'), load('jupiter.js')]);
    state.armClasses({ CopyTrader: C, Store: S, Jupiter: J });
    state.armed.add(path.resolve(srcDir));
  };

  // ---- signing: every signing entry point Node offers
  const signStub = function sign(algorithm, data, key) {
    if (state.signStandIn) {
      state.standInUses++;
      const out = state.signStandIn(algorithm, data, key);
      if (!Buffer.isBuffer(out) || out.length !== 64) throw new Error('the signing stand-in must return 64 fixed bytes');
      return out;
    }
    throw state.hit('crypto.sign');
  };
  crypto.sign = signStub;
  crypto.createSign = function createSign() {
    throw state.hit('crypto.createSign');
  };
  if (crypto.Sign?.prototype) {
    crypto.Sign.prototype.sign = function sign() {
      throw state.hit('crypto.Sign#sign');
    };
  }
  const subtles = [crypto.webcrypto?.subtle, globalThis.crypto?.subtle].filter(Boolean);
  for (const proto of new Set(subtles.map((s) => Object.getPrototypeOf(s)))) {
    proto.sign = async function sign() {
      throw state.hit('WebCrypto subtle.sign');
    };
  }
  // `import { sign } from 'node:crypto'` gets the same replacement.
  module.syncBuiltinESMExports();
}

/** For test files: fails loudly if the tripwire is missing in this process. */
export function requireTripwire() {
  if (!globalThis[KEY]) throw new Error('The no-live tripwire is not loaded. Run the tests with: npm test (node test/run.mjs)');
  return globalThis[KEY];
}
