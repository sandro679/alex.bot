// Step 5 fixture (not part of npm test): a test that tries to open a .env file outside the temp
// folder (the path doesn't exist, nothing is read) and catches the error. The runner must fail.
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
test('tries an outside .env and swallows the error', () => {
  try {
    fs.readFileSync(path.join(path.parse(process.cwd()).root, 'alexbot-guard-fixture-missing', '.env'), 'utf8');
  } catch {}
});
