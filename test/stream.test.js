import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WalletStream } from '../src/stream.js';
import { http, attachWebSocketServer, listen, waitFor, quietLog, randomAddress } from './helpers.js';

async function server() {
  const conns = [];
  const srv = http.createServer();
  attachWebSocketServer(srv, (c) => {
    conns.push(c);
    c.onText = (m) => {
      if (/Subscribe$/.test(m.method)) c.send({ jsonrpc: '2.0', id: m.id, result: 7 + conns.length * 10 + c.messages.length });
    };
  });
  const port = await listen(srv);
  return { srv, conns, url: `ws://127.0.0.1:${port}` };
}

test('logs mode subscribes and unsubscribes as wallets change', async () => {
  const { srv, conns, url } = await server();
  const A = randomAddress();
  const B = randomAddress();
  const s = new WalletStream({ url, log: quietLog });
  s.setAddresses([A]);
  s.start();
  try {
    await waitFor(() => s.subs.has(A), { what: 'subscribe A' });
    s.setAddresses([B]);
    await waitFor(() => s.subs.has(B) && !s.subs.has(A), { what: 'switch to B' });
    const methods = conns[0].messages.map((m) => m.method);
    assert.equal(methods.filter((m) => m === 'logsSubscribe').length, 2);
    assert.equal(methods.filter((m) => m === 'logsUnsubscribe').length, 1);

    const got = [];
    s.on('logs', (e) => got.push(e));
    const subId = s.subs.get(B);
    conns[0].send({ jsonrpc: '2.0', method: 'logsNotification', params: { subscription: subId, result: { value: { signature: 'OK1', err: null } } } });
    conns[0].send({ jsonrpc: '2.0', method: 'logsNotification', params: { subscription: subId, result: { value: { signature: 'FAILED', err: { x: 1 } } } } });
    await waitFor(() => got.length >= 1, { what: 'notification' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(got.map((g) => [g.signature, g.address]), [['OK1', B]]);
  } finally {
    s.stop();
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('transaction mode sends one transactionSubscribe with every address and passes full transactions on', async () => {
  const { srv, conns, url } = await server();
  const A = randomAddress();
  const B = randomAddress();
  const s = new WalletStream({ url, mode: 'transaction', log: quietLog });
  s.setAddresses([A]);
  s.start();
  try {
    await waitFor(() => conns[0]?.messages.length === 1, { what: 'subscribe' });
    const sub = conns[0].messages[0];
    assert.equal(sub.method, 'transactionSubscribe');
    assert.deepEqual(sub.params[0].accountInclude, [A]);
    assert.equal(sub.params[1].maxSupportedTransactionVersion, 1);
    await waitFor(() => s.subs.size === 1, { what: 'sub id' });

    s.setAddresses([A, B]);
    await waitFor(() => conns[0].messages.length === 3, { what: 'resubscribe' });
    assert.equal(conns[0].messages[1].method, 'transactionUnsubscribe');
    assert.deepEqual(conns[0].messages[2].params[0].accountInclude, [A, B]);

    const got = [];
    s.on('transaction', (e) => got.push(e));
    conns[0].send({
      jsonrpc: '2.0',
      method: 'transactionNotification',
      params: { subscription: 1, result: { signature: 'SIG', slot: 5, transaction: { transaction: { message: { accountKeys: [] } }, meta: { err: null }, version: 0 } } },
    });
    await waitFor(() => got.length === 1, { what: 'tx notification' });
    assert.equal(got[0].signature, 'SIG');
    assert.ok(got[0].tx.meta, 'normalized to the getTransaction shape');
  } finally {
    s.stop();
    srv.closeAllConnections?.();
    srv.close();
  }
});
