// Step 5 fixture (not part of npm test): the runner must have removed every proxy variable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('no proxy variables reach the tests', () => {
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY']) assert.equal(process.env[k], undefined, k);
});
