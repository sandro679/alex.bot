// Test helper (R2): takes the folder lock (and optionally a wallet lock) in its own process, prints
// what happened, and keeps holding until killed. Refuses to run without the no-live tripwire.
import { acquireFolderLock, acquireWalletLock } from '../src/instance-lock.js';

if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('lock-child: refusing to run without the no-live tripwire (run it through test/run.mjs)');
  process.exit(2);
}
const { dataDir, wallet = null, go = null } = JSON.parse(process.argv[2]);
if (go) while (Date.now() < go) await new Promise((r) => setTimeout(r, 1)); // start together (race test)
try {
  await acquireFolderLock(dataDir, { version: 'test', log: { info() {}, warn() {}, error() {} } });
  if (wallet) await acquireWalletLock(wallet);
  process.stdout.write('{"got":true}\n');
} catch (e) {
  process.stdout.write(`${JSON.stringify({ got: false, reason: e.lockRefused?.reason ?? e.message })}\n`);
  process.exit(0);
}
setInterval(() => {}, 1 << 30);
