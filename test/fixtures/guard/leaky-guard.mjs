// Step 5 fixture: a BROKEN guard for the self-test's own tests. It loads and reports a summary like
// the real one but lets every connection through and records nothing. The spy under it stops the
// connections, so nothing leaves the computer.
import fs from 'node:fs';
process.on('exit', () => {
  if (process.env.GUARD_LOG) fs.appendFileSync(process.env.GUARD_LOG, `${JSON.stringify({ pid: process.pid, kind: 'summary', local: 0, ipc: 0, blocked: 0, keyReads: 0, envReads: 0 })}\n`);
});
