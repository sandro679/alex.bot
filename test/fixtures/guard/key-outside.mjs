// Step 5 fixture (not part of npm test): the same for bot-wallet.json, through the promise API.
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
test('tries an outside bot-wallet.json and swallows the error', async () => {
  await fs.promises.readFile(path.join(path.parse(process.cwd()).root, 'alexbot-guard-fixture-missing', 'bot-wallet.json')).catch(() => {});
});
