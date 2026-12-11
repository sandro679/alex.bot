// Step 5 self-test, part 1: the spy. Loaded into the probe process BEFORE the network guard, so the
// guard wraps it. Every connection the guard lets through reaches this spy. The spy records it and
// never connects anywhere outside this computer: an outside address is refused here too. So even a
// broken guard can't make the self-test reach the internet. Local and pipe connections pass through.

import net from 'node:net';

const LOCAL = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\]|::ffff:127\.\d+\.\d+\.\d+)$/i;
const spy = { outside: [], local: 0, ipc: 0 };
globalThis[Symbol.for('alexbot.guard-probe-spy')] = spy;

const real = net.Socket.prototype.connect;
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
    spy.ipc++;
    return real.apply(this, args);
  }
  const h = String(host ?? 'localhost');
  if (LOCAL.test(h)) {
    spy.local++;
    return real.apply(this, args);
  }
  spy.outside.push(`${h}:${port}`);
  process.nextTick(() => this.destroy(new Error(`guard probe spy: refused ${h}:${port} (the guard let it through)`)));
  return this;
};
