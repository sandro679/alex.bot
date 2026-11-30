// Test helper (R1.3, O7c): runs the whole app (dashboard included) in its own process, so a test can
// kill it with SIGKILL in the middle of a "Sell all" and start it again on the same data folder.
// Practice only; fake services from the parent test. Refuses to run without the no-live tripwire.
import { createApp } from '../src/app.js';
import { quietLog, waitFor } from './helpers.js';

if (!globalThis[Symbol.for('alexbot.no-live-tripwire')]) {
  console.error('dashboard-child: refusing to run without the no-live tripwire (run it through test/run.mjs)');
  process.exit(2);
}

const { rootDir, env } = JSON.parse(process.argv[2]);
const app = await createApp({ rootDir, port: 0, env, log: quietLog, onQuit: () => {} });
await waitFor(() => app.ctx.bot?.tg.polledOnce, { what: 'bot started', timeoutMs: 15000 });
process.stdout.write(`${JSON.stringify({ url: app.url, startedAt: app.ctx.bot.startedAt })}\n`);
setInterval(() => {}, 1 << 30); // stays up until the test kills it
