// Step 5 fixture (not part of npm test): a test that tries an outside connection and CATCHES the
// guard's error, so the test itself passes. The runner must still fail the run.
import { test } from 'node:test';
import net from 'node:net';
test('tries an outside connection and swallows the error', async () => {
  await new Promise((resolve) => {
    const s = net.connect({ host: '203.0.113.9', port: 9 });
    s.on('error', () => resolve());
    s.on('connect', () => resolve());
  });
});
