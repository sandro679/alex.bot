// Network isolation for the headless Chrome used by whole-app tests. Development tool only.
//
// Chrome is started with every request sent to a local "trap" proxy that records it and refuses it,
// with all name lookups except localhost switched off, and with Chrome's background services off.
// Pages on 127.0.0.1 / localhost still work (Chrome never sends loopback through a proxy).
//
// launchTrappedChrome() FIRST runs selfCheck(): a short Chrome run whose page tries to reach an
// outside address (a reserved .example name, so nothing real is contacted even if the trap failed).
// The check passes only if that attempt was caught by the trap AND the page saw it fail AND a local
// request worked. If not, it throws and the whole-app test must not start.

import http from 'node:http';
import { spawn } from 'node:child_process';

export function chromeNetworkFlags(trapPort) {
  return [
    `--proxy-server=http://127.0.0.1:${trapPort}`,
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-domain-reliability',
    '--disable-default-apps',
    '--no-pings',
    '--no-first-run',
    '--metrics-recording-only',
  ];
}

/** A local proxy that records every request and refuses it. */
export async function startTrap() {
  const caught = [];
  const server = http.createServer((req, res) => {
    caught.push({ at: Date.now(), kind: req.method, target: req.url });
    res.writeHead(403);
    res.end();
  });
  server.on('connect', (req, sock) => {
    caught.push({ at: Date.now(), kind: 'CONNECT', target: req.url });
    // The browser may reset a refused tunnel at once; the request is already recorded and refused, so a
    // reset must not become an uncaught error in the process running the trap (found 30 Nov).
    sock.on('error', () => {});
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, caught, close: () => new Promise((r) => server.close(() => r())) };
}

export async function selfCheck({ chromeBin = 'google-chrome', timeoutMs = 40_000 } = {}) {
  const trap = await startTrap();
  const page = http.createServer((req, res) => {
    if (req.url === '/local') return res.end('ok');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><head><title>waiting</title></head><body><p id="s">waiting</p><script>
      fetch('https://trap-probe.example/').then(() => { document.getElementById('s').textContent = 'OUTSIDE REACHED'; })
        .catch(() => { document.getElementById('s').textContent = 'outside blocked'; });
      fetch('/local').then((r) => r.text()).then((t) => { document.title = 'local ' + t; });
    </script></body></html>`);
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  try {
    const dom = await new Promise((resolve) => {
      let out = '';
      const c = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-gpu', ...chromeNetworkFlags(trap.port), `--user-data-dir=/tmp/chrome-trap-check-${process.pid}-${Date.now()}`, '--virtual-time-budget=8000', '--dump-dom', `http://127.0.0.1:${page.address().port}/`]);
      c.stdout.on('data', (d) => (out += d));
      c.on('error', () => resolve(''));
      c.on('exit', () => resolve(out));
      setTimeout(() => c.kill(), timeoutMs);
    });
    await new Promise((r) => setTimeout(r, 300));
    const pageSaw = (dom.match(/<p id="s">([^<]*)/) ?? [])[1] ?? null;
    const local = /<title>local ok<\/title>/.test(dom);
    const probeCaught = trap.caught.some((c) => /trap-probe\.example/.test(c.target));
    return { ok: pageSaw === 'outside blocked' && local && probeCaught, pageSaw, local, probeCaught, caught: [...trap.caught] };
  } finally {
    page.close();
    await trap.close();
  }
}

/** Runs selfCheck(), then starts Chrome behind a fresh trap. Throws if isolation can't be proven. */
export async function launchTrappedChrome({ args = [], chromeBin = 'google-chrome' } = {}) {
  const check = await selfCheck({ chromeBin });
  if (!check.ok) throw new Error(`Chrome network isolation could not be verified: ${JSON.stringify(check)}`);
  const trap = await startTrap();
  const chrome = spawn(chromeBin, ['--headless=new', '--no-sandbox', '--disable-gpu', ...chromeNetworkFlags(trap.port), ...args], { stdio: 'ignore' });
  return { chrome, trap, check };
}
