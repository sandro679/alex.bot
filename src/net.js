// fetch() with readable errors ("can't reach Jupiter" instead of "fetch failed").

import { WarmHost } from './warm.js';

// v4.10.0 copy speed: services with a connection that is kept open (src/warm.js). Empty unless the real app
// calls keepWarm(), so tests and every other service (Telegram, AI) use fetch() alone.
const warm = new Map(); // origin -> WarmHost
/** No answer from the open connection after this long: ask over fetch() as well, and take the first answer. */
export const WARM_HEDGE_MS = 700;

/** Keeps a connection to each of these services open (https only). Returns a function that stops it. */
export function keepWarm(urls, { protocol = 'https:', ...options } = {}) {
  const mine = [];
  for (const url of urls) {
    let u;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    if (u.protocol !== protocol || warm.has(u.origin)) continue;
    const host = new WarmHost(u.origin, options);
    warm.set(u.origin, host);
    mine.push(u.origin);
    host.start();
  }
  return () => {
    for (const o of mine) {
      warm.get(o)?.stop();
      warm.delete(o);
    }
  };
}

/** Is the connection to this service open right now? (null = it isn't one of the kept ones) */
export function warmReady(url) {
  const h = warm.get(new URL(url).origin);
  return h ? h.ready : null;
}

/**
 * A read over the open connection, with fetch() behind it. Only for requests that may safely be sent twice.
 * The answer (or the error) is what fetch() would give whenever the open connection can't answer.
 */
async function warmFetch(host, url, options) {
  const first = host.request(url, options);
  let timer;
  const slow = new Promise((r) => (timer = setTimeout(() => r('slow'), WARM_HEDGE_MS)));
  const got = await Promise.race([first, slow]);
  clearTimeout(timer);
  if (got && got !== 'slow') return got;
  if (!got) return fetch(url, options);
  const second = fetch(url, options);
  second.catch(() => {}); // it may lose the race: never an unhandled rejection
  return Promise.race([first.then((r) => r ?? second), second.catch(async (e) => {
    const r = await first;
    if (r) return r;
    throw e;
  })]);
}

/** `readOnly`: this POST only reads (Solana RPC reads), so it may use the open connection. A GET always may. */
export async function netFetch(service, url, { readOnly = false, ...options } = {}) {
  try {
    const host = warm.size && (readOnly || (options.method ?? 'GET') === 'GET') ? warm.get(new URL(url).origin) : null;
    return host?.ready ? await warmFetch(host, url, options) : await fetch(url, options);
  } catch (e) {
    const code = e.cause?.code || e.name;
    let why;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') why = 'it took too long to answer';
    else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') why = 'address not found, check the internet connection';
    else if (code === 'ECONNREFUSED' || code === 'ECONNRESET') why = 'connection refused or dropped';
    else why = e.cause?.message || e.message;
    const err = new Error(`can't reach ${service} (${why})`);
    err.retryable = true;
    err.network = true;
    throw err;
  }
}
