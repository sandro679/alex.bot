// Test-safety guard, loaded into every Node process of a test run with
//   NODE_OPTIONS="--import=./tools/security/no-network-guard.mjs" GUARD_LOG=/path/log.jsonl
// 1. Blocks (and records) any network connection that is not to this machine (127.x, localhost, ::1).
// 2. Records every read of a file named bot-wallet.json or .env, and whether it was inside the temp folder.
// It changes nothing in the bot; it only watches the test processes.

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';

const LOG = process.env.GUARD_LOG;
const TMP = fs.realpathSync(os.tmpdir());
const counts = { local: 0, ipc: 0, blocked: 0, keyReads: 0, envReads: 0 };
const write = (obj) => {
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ...obj })}\n`);
};

const LOCAL = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\]|::ffff:127\.\d+\.\d+\.\d+)$/i;
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  let host;
  let port;
  let ipc = null;
  if (a && typeof a === 'object') {
    host = a.host;
    port = a.port;
    ipc = a.path ?? null;
  } else if (typeof a === 'number' || (typeof a === 'string' && /^\d+$/.test(a))) {
    port = a;
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  } else if (typeof a === 'string') {
    ipc = a;
  }
  if (ipc) {
    counts.ipc++;
    return origConnect.apply(this, args);
  }
  const h = String(host ?? 'localhost');
  if (LOCAL.test(h)) {
    counts.local++;
    return origConnect.apply(this, args);
  }
  counts.blocked++;
  write({ kind: 'BLOCKED_CONNECTION', host: h, port });
  process.nextTick(() => this.destroy(new Error(`test guard: blocked a connection to ${h}:${port}`)));
  return this;
};

const watchPath = (p) => {
  const s = typeof p === 'string' ? p : p instanceof URL ? p.pathname : Buffer.isBuffer(p) ? p.toString() : '';
  if (!s) return;
  const isKey = /bot-wallet\.json$/.test(s);
  const isEnv = /(^|[\\/])\.env$/.test(s);
  if (!isKey && !isEnv) return;
  let real = s;
  try {
    real = fs.realpathSync(s);
  } catch {}
  const inTmp = real.startsWith(TMP);
  if (isKey) counts.keyReads++;
  else counts.envReads++;
  if (!inTmp) write({ kind: isKey ? 'KEY_FILE_OUTSIDE_TEMP' : 'ENV_FILE_OUTSIDE_TEMP', path: real });
};
for (const name of ['readFileSync', 'openSync']) {
  const orig = fs[name];
  fs[name] = function (p, ...rest) {
    watchPath(p);
    return orig.call(this, p, ...rest);
  };
}
const origRead = fs.promises.readFile;
fs.promises.readFile = function (p, ...rest) {
  watchPath(p);
  return origRead.call(this, p, ...rest);
};

process.on('exit', () => write({ kind: 'summary', argv: process.argv.slice(1).join(' ').slice(-120), ...counts }));
