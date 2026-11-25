// A fake Claude / Grok server for tests.

import { createHash } from 'node:crypto';
import { http, listen, readBody } from './helpers.js';

/** Like real Claude: a thinking block's signature is tied to the system prompt it was made with. */
export const thinkingSignature = (system) => 'sig:' + createHash('sha256').update(String(system ?? '')).digest('hex').slice(0, 16);

function badThinking(body) {
  for (const [i, m] of (body?.messages ?? []).entries()) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const [j, b] of m.content.entries()) {
      if (b?.type === 'thinking' && b.signature !== thinkingSignature(body.system)) {
        return `messages.${i}.content.${j}: Invalid \`signature\` in \`thinking\` block. The \`system\` prompt differs from the one this block was created with.`;
      }
    }
  }
  return null;
}

/** A fake AI server. `script` is a list of functions (requestBody) => responseBody, used in order. */
export async function fakeAiServer() {
  const s = { requests: [], script: [], badKey: 'BAD-KEY-0000000000000000' };
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const key = req.headers['x-api-key'] || String(req.headers.authorization ?? '').replace('Bearer ', '');
    s.requests.push({ path: req.url, body, key });
    res.setHeader('content-type', 'application/json');
    if (key === s.badKey) {
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: { message: 'invalid x-api-key' } }));
    }
    const thinkingError = req.url.includes('/v1/messages') ? badThinking(body) : null;
    if (thinkingError) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: thinkingError } }));
    }
    const step = s.script.shift();
    const out = step ? step(body, req.url) : req.url.includes('/v1/messages') ? { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' } : { choices: [{ message: { role: 'assistant', content: 'OK' } }] };
    res.end(JSON.stringify(out));
  });
  s.port = await listen(server);
  s.url = `http://127.0.0.1:${s.port}`;
  s.close = () => {
    server.closeAllConnections?.();
    server.close();
  };
  return s;
}

