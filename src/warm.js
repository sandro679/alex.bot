// v4.10.0 copy speed: connections that stay open. A copied trade comes minutes after the last one, and by
// then fetch() has closed its connection: opening a new one (name lookup, TCP, TLS) cost 200-300 ms on
// every copy. This keeps one HTTP/2 connection per service open with small pings (no request, no Helius
// credits) and opens it again when the service closes it.
//
// Only reads go through it (net.js decides). It can never make a read fail: whatever goes wrong here gives
// null, and the caller uses fetch() exactly as before. Only the real app turns it on (src/index.js).

import http2 from 'node:http2';

const PING_MS = 20_000;
const PING_ANSWER_MS = 5_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 60_000;
const NOT_COPIED = new Set(['connection', 'host', 'keep-alive', 'transfer-encoding', 'upgrade']);

export class WarmHost {
  constructor(origin, { connect = http2.connect, pingMs = PING_MS, pingAnswerMs = PING_ANSWER_MS, retryMinMs = RETRY_MIN_MS } = {}) {
    this.origin = origin;
    this.connectImpl = connect;
    this.pingMs = pingMs;
    this.pingAnswerMs = pingAnswerMs;
    this.retryMinMs = retryMinMs;
    this.retryMs = retryMinMs;
    this.session = null;
    this.ready = false;
    this.stopped = true;
    this.stats = { opened: 0, used: 0, failed: 0 };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.drop(this.session);
  }

  open() {
    if (this.stopped || this.session) return;
    let s;
    try {
      s = this.connectImpl(this.origin);
    } catch {
      return this.retryLater();
    }
    this.session = s;
    s.on('error', () => {}); // a 'close' follows
    s.once('connect', () => {
      if (this.session !== s) return;
      this.ready = true;
      this.openedAt = Date.now();
      this.stats.opened++;
      this.pingTimer = setInterval(() => this.ping(s), this.pingMs);
      this.pingTimer.unref?.();
    });
    s.once('goaway', () => this.drop(s)); // the service is closing it: no new request on it
    s.once('close', () => this.drop(s));
    // A connection that never opens must not stay "opening" for ever.
    this.openTimer = setTimeout(() => !this.ready && this.drop(s), 10_000);
    this.openTimer.unref?.();
  }

  /** Lets go of a session (requests already running on it finish) and opens a new one. */
  drop(s) {
    if (!s || this.session !== s) return;
    // One that stayed open for a while was fine: open the next at once-ish. One that didn't: wait longer each time.
    if (this.ready && Date.now() - this.openedAt > 10_000) this.retryMs = this.retryMinMs;
    this.session = null;
    this.ready = false;
    clearInterval(this.pingTimer);
    clearTimeout(this.openTimer);
    try {
      s.close();
    } catch {}
    const kill = setTimeout(() => s.destroy(), 10_000); // a dead connection never finishes closing
    kill.unref?.();
    this.retryLater();
  }

  retryLater() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  /** Keeps the connection open, and notices one that died silently (the computer slept, the Wi-Fi changed). */
  ping(s) {
    if (this.session !== s) return;
    const dead = setTimeout(() => {
      this.drop(s);
      s.destroy();
    }, this.pingAnswerMs);
    dead.unref?.();
    try {
      s.ping((e) => {
        clearTimeout(dead);
        if (e) this.drop(s);
      });
    } catch {
      clearTimeout(dead);
      this.drop(s);
    }
  }

  /** The answer as a normal Response, or null when this connection can't give one (use fetch then). */
  request(url, { method = 'GET', headers = {}, body, signal } = {}) {
    const s = this.session;
    if (!this.ready || !s || s.closed || s.destroyed || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let req;
      let status = 0;
      const got = new Headers();
      const parts = [];
      let finished = false;
      const done = (value) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', onAbort);
        if (value) this.stats.used++;
        else this.stats.failed++;
        resolve(value);
      };
      const onAbort = () => {
        req?.close(http2.constants.NGHTTP2_CANCEL);
        done(null);
      };
      try {
        const u = new URL(url);
        const h = { ':method': method, ':path': u.pathname + u.search };
        for (const [k, v] of Object.entries(headers)) if (!NOT_COPIED.has(k.toLowerCase())) h[k.toLowerCase()] = v;
        req = s.request(h);
      } catch {
        return done(null);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('response', (h) => {
        status = Number(h[':status']);
        for (const [k, v] of Object.entries(h)) if (!k.startsWith(':')) for (const x of [].concat(v)) got.append(k, String(x));
      });
      req.on('data', (d) => parts.push(d));
      req.on('error', () => done(null));
      req.on('end', () => {
        // A compressed answer was not asked for; if one comes anyway, fetch() reads it.
        if (!(status >= 200 && status <= 599) || got.has('content-encoding')) return done(null);
        done(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(parts), { status, headers: got }));
      });
      req.on('close', () => done(null)); // closed without an answer (after 'end' this does nothing)
      req.end(body ?? undefined);
    });
  }
}
