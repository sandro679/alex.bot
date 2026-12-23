// Live feed of the watched wallets' transactions over the RPC WebSocket.
//
// Two modes:
//  - 'logs' (default, works on Helius' free plan): logsSubscribe per address. We get the
//    signature instantly and then fetch the full transaction.
//  - 'transaction' (Helius Developer plan and up): one transactionSubscribe that delivers the
//    full transaction straight away, a few hundred ms faster.

import { EventEmitter } from 'node:events';
import { tradeHint } from './hint.js';

const TX_KEY = '__tx__';

export class WalletStream extends EventEmitter {
  constructor({ url, mode = 'logs', log = console, pingMs = 30_000, silentReconnectMs = 300_000 } = {}) {
    super();
    this.url = url;
    this.mode = mode;
    this.log = log;
    this.pingMs = pingMs;
    this.silentReconnectMs = silentReconnectMs;
    this.addresses = new Set();
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map(); // request id -> { kind, address }
    this.subs = new Map(); // address (or TX_KEY) -> subscription id
    this.subToKey = new Map(); // subscription id -> address (or TX_KEY)
    this.accounts = new Set(); // v4.12.0: launch curves of open coins (live stop-loss)
    this.accountSubs = new Map(); // curve address -> subscription id
    this.subToAccount = new Map(); // subscription id -> curve address
    this.backoff = 1000;
    this.stopped = true;
    this.lastMessageAt = 0;
  }

  start() {
    this.stopped = false;
    this.connect();
    this.timer = setInterval(() => this.tick(), this.pingMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    try {
      this.ws?.close();
    } catch {}
  }

  isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  setAddresses(list) {
    const next = new Set(list);
    const prev = this.addresses;
    this.addresses = next;
    if (this.mode === 'transaction') {
      const changed = next.size !== prev.size || [...next].some((a) => !prev.has(a));
      if (changed && this.isOpen()) this.resubscribeTx();
      return;
    }
    for (const a of prev) if (!next.has(a)) this.unsubscribeLogs(a);
    if (this.isOpen()) for (const a of next) if (!prev.has(a)) this.subscribeLogs(a);
  }

  /** v4.12.0: the accounts (launch curves of open coins) whose every change is wanted. */
  setAccounts(list) {
    const next = new Set(list);
    const prev = this.accounts;
    this.accounts = next;
    if (!this.isOpen()) return; // subscribed when the connection opens
    for (const a of prev) if (!next.has(a)) this.unsubscribeAccount(a);
    for (const a of next) if (!prev.has(a)) this.subscribeAccount(a);
  }

  connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.log.error(`WebSocket: ${e.message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.backoff = 1000;
      this.lastMessageAt = Date.now();
      this.pending.clear();
      this.subs.clear();
      this.subToKey.clear();
      this.accountSubs.clear();
      this.subToAccount.clear();
      this.log.info(`Stream connected (${this.mode} mode, ${this.addresses.size} addresses)`);
      this.emit('open');
      if (this.mode === 'transaction') this.subscribeTx();
      else for (const a of this.addresses) this.subscribeLogs(a);
      for (const a of this.accounts) this.subscribeAccount(a);
    });
    ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.emit('close');
      if (!this.stopped) {
        this.log.warn(`Stream disconnected, reconnecting in ${this.backoff / 1000}s`);
        this.scheduleReconnect();
      }
    });
    ws.addEventListener('error', () => {}); // a 'close' always follows
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30_000);
  }

  send(obj) {
    if (this.isOpen()) this.ws.send(JSON.stringify(obj));
  }

  request(method, params, pendingInfo) {
    const id = this.nextId++;
    if (pendingInfo) this.pending.set(id, pendingInfo);
    this.send({ jsonrpc: '2.0', id, method, params });
  }

  subscribeLogs(address) {
    this.request('logsSubscribe', [{ mentions: [address] }, { commitment: 'processed' }], { kind: 'logs', address });
  }

  unsubscribeLogs(address) {
    const subId = this.subs.get(address);
    if (subId != null) {
      this.request('logsUnsubscribe', [subId]);
      this.subToKey.delete(subId);
    }
    this.subs.delete(address);
  }

  subscribeAccount(address) {
    this.request('accountSubscribe', [address, { encoding: 'base64', commitment: 'processed' }], { kind: 'account', address });
  }

  unsubscribeAccount(address) {
    const subId = this.accountSubs.get(address);
    if (subId != null) {
      this.request('accountUnsubscribe', [subId]);
      this.subToAccount.delete(subId);
    }
    this.accountSubs.delete(address);
  }

  subscribeTx() {
    if (this.addresses.size === 0) return;
    this.request(
      'transactionSubscribe',
      [
        { accountInclude: [...this.addresses], vote: false, failed: false },
        {
          commitment: 'processed',
          encoding: 'jsonParsed',
          transactionDetails: 'full',
          showRewards: false,
          maxSupportedTransactionVersion: 1,
        },
      ],
      { kind: 'tx' },
    );
  }

  resubscribeTx() {
    const subId = this.subs.get(TX_KEY);
    if (subId != null) {
      this.request('transactionUnsubscribe', [subId]);
      this.subToKey.delete(subId);
      this.subs.delete(TX_KEY);
    }
    this.subscribeTx();
  }

  onMessage(data) {
    this.lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }

    if (msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (p.kind === 'account') {
        // The trade feed doesn't depend on this: a refusal only means the 20-second check stays alone.
        if (msg.error) this.log.warn(`Live price of an open coin not available: ${msg.error.message}`);
        else if (!this.accounts.has(p.address) || this.accountSubs.has(p.address)) this.request('accountUnsubscribe', [msg.result]); // closed (or asked twice) meanwhile
        else {
          this.accountSubs.set(p.address, msg.result);
          this.subToAccount.set(msg.result, p.address);
        }
        return;
      }
      if (msg.error) {
        this.log.error(`Subscribe failed: ${msg.error.message}`);
        this.emit('subscribeError', { ...p, error: msg.error });
        return;
      }
      if (p.kind === 'logs' && !this.addresses.has(p.address)) {
        this.request('logsUnsubscribe', [msg.result]); // removed while we were subscribing
        return;
      }
      const key = p.kind === 'tx' ? TX_KEY : p.address;
      this.subs.set(key, msg.result);
      this.subToKey.set(msg.result, key);
      return;
    }

    if (msg.method === 'accountNotification') {
      const address = this.subToAccount.get(msg.params?.subscription);
      const data = msg.params?.result?.value?.data?.[0];
      if (address && typeof data === 'string') this.emit('account', { address, data });
    } else if (msg.method === 'logsNotification') {
      const address = this.subToKey.get(msg.params?.subscription);
      const value = msg.params?.result?.value;
      if (!address || !value?.signature || value.err) return; // failed transactions are ignored
      this.lastEventAt = Date.now();
      const receivedAt = Date.now();
      let hint = null; // v4.10.0: the coin, when the feed's log lines already name it
      try {
        hint = tradeHint(value.logs);
      } catch {}
      this.emit('logs', { signature: value.signature, address, receivedAt, ...(hint ? { hint } : {}) });
    } else if (msg.method === 'transactionNotification') {
      const r = msg.params?.result;
      if (!r) return;
      const tx = r.transaction?.meta ? r.transaction : r;
      const signature = r.signature ?? tx?.transaction?.signatures?.[0];
      if (!signature) return;
      this.lastEventAt = Date.now();
      this.emit('transaction', { signature, tx, receivedAt: Date.now() });
    }
  }

  tick() {
    if (!this.isOpen()) return;
    if (Date.now() - this.lastMessageAt > this.silentReconnectMs) {
      this.log.warn('Stream has been silent for a while, reconnecting to be safe');
      try {
        this.ws.close();
      } catch {}
      return;
    }
    // Keeps the connection from being closed as idle (Helius closes idle sockets after 10 min).
    this.send({ jsonrpc: '2.0', id: this.nextId++, method: 'ping' });
  }
}
