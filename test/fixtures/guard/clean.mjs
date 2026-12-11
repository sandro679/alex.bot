// Step 5 fixture (not part of npm test): a clean test, with one local connection.
import { test } from 'node:test';
import net from 'node:net';
test('local only', async () => {
  const server = net.createServer((c) => c.end());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port: server.address().port });
    s.on('connect', () => (s.destroy(), resolve()));
    s.on('error', reject);
  });
  server.close();
});
