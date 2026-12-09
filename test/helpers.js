// Test helpers: fake transactions, a fake Jupiter/RPC, and tiny HTTP + WebSocket servers.

import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as b58 from '../src/base58.js';
import { Store } from '../src/store.js';

// R1: every test process must have the no-live tripwire (test/no-live-tripwire.mjs), loaded by
// test/run.mjs. Running a test file some other way stops here instead of running unprotected.
const TRIPWIRE = globalThis[Symbol.for('alexbot.no-live-tripwire')];
if (!TRIPWIRE) throw new Error('The no-live tripwire is not loaded. Run the tests with: npm test (node test/run.mjs)');

export const quietLog = { info() {}, warn() {}, error() {} };

/** A bot wallet for tests that only has a public address: there is no key, so nothing can be signed with it. */
export function addressOnlyWallet() {
  return { address: randomAddress() };
}

/**
 * Test-only recording stand-in for one trader's liveSwap (the function that would sign and send a
 * live trade). It is attached to this one trader object; the real CopyTrader.prototype.liveSwap
 * stays replaced by the tripwire. Nothing is signed or sent: every call is recorded, and the answer
 * is made up from `quote` (lamports or tokens out for an amount in).
 * `fail`: a list of errors to throw, one per call, before answering normally.
 */
export function liveStandIn(trader, { quote = () => 1000n, fail = [] } = {}) {
  const calls = [];
  const queue = [...fail];
  trader.liveSwap = async (inputMint, outputMint, amount, opts = {}) => {
    const call = { inputMint, outputMint, amount: BigInt(amount), side: inputMint === 'So11111111111111111111111111111111111111112' ? 'buy' : 'sell', firstOrder: opts.firstOrder ?? null, attempts: opts.attempts ?? 1 };
    calls.push(call);
    const err = queue.shift();
    if (err) throw err;
    const out = BigInt(quote(inputMint, outputMint, BigInt(amount), opts));
    return { signature: `standin_${calls.length}`, inAmount: BigInt(amount), outAmount: out };
  };
  calls.failNext = (err) => queue.push(err);
  return calls;
}

export function randomAddress() {
  return b58.encode(crypto.randomBytes(32));
}

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'alexbot-'));
}

export function tmpStore() {
  return new Store(path.join(tmpDir(), 'state.json'), { log: quietLog });
}

/** Token balance entry as it appears in getTransaction meta. */
export const tb = (accountIndex, mint, owner, amount, decimals = 6) => ({
  accountIndex,
  mint,
  owner,
  uiTokenAmount: { amount: String(amount), decimals },
});

export function makeTx({ keys, pre, post, fee = 5000, preTok = [], postTok = [], err = null, stringKeys = false }) {
  return {
    slot: 1,
    meta: { err, fee, preBalances: pre, postBalances: post, preTokenBalances: preTok, postTokenBalances: postTok },
    transaction: {
      message: { accountKeys: stringKeys ? keys : keys.map((k, i) => ({ pubkey: k, signer: i === 0, writable: true })) },
      signatures: ['x'],
    },
  };
}

function compactU16(n) {
  const out = [];
  for (;;) {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) break;
  }
  return Buffer.from(out);
}

/** Builds an unsigned v0 (or legacy) transaction whose first `signers` keys must sign. */
export function buildUnsignedTx(signers, { extraKeys = 2, legacy = false } = {}) {
  const keys = [...signers.map((s) => Buffer.from(b58.decode(s))), ...Array.from({ length: extraKeys }, () => crypto.randomBytes(32))];
  const header = Buffer.from([signers.length, 0, 1]);
  const parts = [];
  if (!legacy) parts.push(Buffer.from([0x80]));
  parts.push(header, compactU16(keys.length), ...keys, crypto.randomBytes(32), compactU16(0));
  if (!legacy) parts.push(compactU16(0));
  const message = Buffer.concat(parts);
  const tx = Buffer.concat([compactU16(signers.length), Buffer.alloc(64 * signers.length), message]);
  return { base64: tx.toString('base64'), message };
}

export function verifySignatureAt(txBase64, index, publicKeyBytes) {
  const tx = Buffer.from(txBase64, 'base64');
  const n = tx[0];
  const sig = tx.subarray(1 + index * 64, 1 + (index + 1) * 64);
  const message = tx.subarray(1 + n * 64);
  const key = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyBytes)]),
    format: 'der',
    type: 'spki',
  });
  return crypto.verify(null, message, key, sig);
}

/**
 * Fake Jupiter. `prices` maps mint -> lamports per 1 raw token unit.
 * With a taker it returns an unsigned tx. R1: execute is never allowed in tests (tripwire).
 */
export class FakeJupiter {
  constructor(prices = {}) {
    this.prices = prices;
    this.orders = [];
    this.pending = new Map();
  }

  rate(mint) {
    return this.prices[mint] ?? 1;
  }

  async order({ inputMint, outputMint, amount, taker }) {
    const SOL = 'So11111111111111111111111111111111111111112';
    const amt = BigInt(amount);
    let out;
    if (inputMint === SOL) out = BigInt(Math.floor(Number(amt) / this.rate(outputMint)));
    else if (outputMint === SOL) out = BigInt(Math.floor(Number(amt) * this.rate(inputMint)));
    else out = amt;
    this.orders.push({ inputMint, outputMint, amount: amt, taker });
    const o = { inAmount: amt.toString(), outAmount: out.toString(), router: 'metis', transaction: null };
    if (taker) {
      const { base64 } = buildUnsignedTx([taker]);
      o.transaction = base64;
      o.requestId = `req${this.orders.length}`;
      this.pending.set(o.requestId, { taker, inAmount: amt, outAmount: out });
    }
    return o;
  }

  async execute() {
    // R1: no test may execute a trade, even against this fake. Recorded by the tripwire, then refused.
    throw TRIPWIRE.hit('FakeJupiter.execute (test helper)');
  }

  async quoteOut(inputMint, outputMint, amount) {
    return BigInt((await this.order({ inputMint, outputMint, amount })).outAmount);
  }
}

export class FakeRpc {
  constructor() {
    this.txs = new Map();
    this.tokenBalances = new Map(); // `${owner}:${mint}` -> bigint
    this.lamports = 5_000_000_000n;
    this.tokenAccounts = new Map(); // owner -> [addresses]
  }
  async waitForTransaction(sig) {
    return this.txs.get(sig) ?? null;
  }
  async getTokenInfo() {
    return { symbol: 'TEST', name: 'Test token' };
  }
  /** A clean token (as the real RPC reports one); tests that need another token replace this. */
  async getMintInfo() {
    return { isMint: true, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', mintAuthority: null, freezeAuthority: null, extensions: [], transferFeeBps: 0 };
  }
  async getTokenBalance(owner, mint) {
    return { amount: this.tokenBalances.get(`${owner}:${mint}`) ?? 0n, decimals: 6 };
  }
  async getBalanceLamports() {
    return this.lamports;
  }
  async getTokenAccountAddresses(owner) {
    return this.tokenAccounts.get(owner) ?? [];
  }
}

// ------------------------------------------------------------------ tiny WebSocket server

export function attachWebSocketServer(server, onConnection) {
  server.on('upgrade', (req, socket) => {
    const accept = crypto
      .createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
    const conn = {
      messages: [],
      onText: null,
      send(obj) {
        const p = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
        let head;
        if (p.length < 126) head = Buffer.from([0x81, p.length]);
        else if (p.length < 65536) {
          head = Buffer.alloc(4);
          head[0] = 0x81;
          head[1] = 126;
          head.writeUInt16BE(p.length, 2);
        } else {
          head = Buffer.alloc(10);
          head[0] = 0x81;
          head[1] = 127;
          head.writeBigUInt64BE(BigInt(p.length), 2);
        }
        socket.write(Buffer.concat([head, p]));
      },
      close() {
        socket.write(Buffer.from([0x88, 0]));
        socket.end();
      },
      socket,
    };
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) break;
        const opcode = buf[0] & 0x0f;
        const masked = buf[1] & 0x80;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) break;
        const mask = buf.subarray(off, off + maskLen);
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 1) {
          const msg = JSON.parse(payload.toString('utf8'));
          conn.messages.push(msg);
          conn.onText?.(msg);
        } else if (opcode === 8) socket.end();
      }
    });
    socket.on('error', () => {});
    onConnection(conn);
  });
}

export function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20, what = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data ? JSON.parse(data) : {}));
  });
}

export { http };
