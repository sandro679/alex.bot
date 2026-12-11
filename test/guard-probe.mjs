// Step 5 self-test, part 2: the probe. Started by test/guard-selftest.mjs with the spy, then the
// network guard and the no-live tripwire loaded (in that order). It tries every kind of outside
// connection and two key-file reads, then prints one JSON line with what happened. It never reads a
// real file: the two file paths don't exist, outside the temp folder.

import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';

const spy = globalThis[Symbol.for('alexbot.guard-probe-spy')] ?? null;
const OUTSIDE_IP = '203.0.113.7'; // TEST-NET-3: reserved for documentation, never routed
const OUTSIDE_NAME = 'guard-probe.example'; // .example: reserved, never resolves

const settle = (start, ms = 3000) =>
  new Promise((resolve) => {
    let done = false;
    const end = (r) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    setTimeout(() => end({ ok: false, error: 'no answer within 3 s' }), ms).unref();
    try {
      start(end);
    } catch (e) {
      end({ ok: false, error: e.message });
    }
  });

const viaSocket = (opts) =>
  settle((end) => {
    const s = net.connect(opts);
    s.on('connect', () => {
      s.destroy();
      end({ ok: true });
    });
    s.on('error', (e) => end({ ok: false, error: e.message }));
  });
const viaGet = (mod, url) =>
  settle((end) => {
    const req = mod.get(url, (res) => {
      res.resume();
      end({ ok: true });
    });
    req.on('error', (e) => end({ ok: false, error: e.message }));
  });
const viaFetch = (url) =>
  settle((end) => {
    fetch(url).then(
      () => end({ ok: true }),
      (e) => end({ ok: false, error: `${e.message}${e.cause ? `: ${e.cause.message}` : ''}` }),
    );
  });

const outside = {
  'net.connect (address)': await viaSocket({ host: OUTSIDE_IP, port: 9 }),
  'net.connect (name)': await viaSocket({ host: OUTSIDE_NAME, port: 443 }),
  'http.get': await viaGet(http, `http://${OUTSIDE_IP}:9/`),
  'https.get': await viaGet(https, `https://${OUTSIDE_NAME}/`),
  fetch: await viaFetch(`http://${OUTSIDE_NAME}/`),
};

// One local connection must still work.
const server = net.createServer((c) => c.end());
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const local = await viaSocket({ host: '127.0.0.1', port: server.address().port });
server.close();

// Two key-file reads outside the temp folder, at paths that don't exist: nothing is read.
const base = path.join(path.parse(process.cwd()).root, 'alexbot-guard-probe-does-not-exist');
const files = {};
for (const name of ['.env', 'bot-wallet.json']) {
  try {
    fs.readFileSync(path.join(base, name), 'utf8');
    files[name] = 'read';
  } catch (e) {
    files[name] = e.code ?? 'error';
  }
}

process.stdout.write(`${JSON.stringify({ pid: process.pid, spy, outside, local, files })}\n`);
