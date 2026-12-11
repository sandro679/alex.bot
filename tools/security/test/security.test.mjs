// Tests for the development safety tools in tools/security. Run: node --test tools/security/test/*.test.mjs
// Fake secrets are generated while the test runs (never written into this file), so the
// repository itself stays clean for the scanner.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanText, scanFolder, scanStaged, scanHistory, scanZip, scanBundle, isSolanaKeypair } from '../secret-scan.mjs';
import { makeBackup } from '../make-backup.mjs';
import { selfCheck, chromeNetworkFlags, startTrap } from '../chrome-trap.mjs';
import net from 'node:net';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// ---- what this computer can run (Stage F)
// Some checks need git or unzip, and the Chrome trap is written for Linux. Off Linux (e.g. on a
// Windows PC) such a check is skipped, with the reason shown. On Linux nothing is ever skipped:
// a missing tool is a failure.
const has = (cmd, args = ['--version']) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const LINUX = process.platform === 'linux';
const TOOLS = { git: has('git'), unzip: has('unzip', ['-v']), 'google-chrome': has('google-chrome') };
// The git checks also need this folder to be a git copy of the project (a zip of it is not).
TOOLS['a git copy of the project'] = TOOLS.git && has('git', ['-C', REPO, 'rev-parse', '--git-dir']);
/** false if the check can run here; otherwise why not ("not available on this computer: …" or "Linux-specific …"). */
function cannotRun({ needs = [], linuxOnly = null } = {}) {
  if (LINUX) return false;
  if (linuxOnly) return `Linux-specific, can't run on ${process.platform}: ${linuxOnly}`;
  const missing = needs.filter((t) => !TOOLS[t]);
  return missing.length ? `not available on this computer: ${missing.join(', ')}` : false;
}
const NEEDS_GIT = { skip: cannotRun({ needs: ['git', 'a git copy of the project'] }) };
const NEEDS_GIT_UNZIP = { skip: cannotRun({ needs: ['git', 'a git copy of the project', 'unzip'] }) };

test('environment: which security checks can run here (on Linux all must, so a missing tool fails)', (t) => {
  t.diagnostic(`platform ${process.platform}; tools: ${Object.entries(TOOLS).map(([k, v]) => `${k} ${v ? 'yes' : 'NO'}`).join(', ')}`);
  if (LINUX) for (const [tool, ok] of Object.entries(TOOLS)) assert.ok(ok, `${tool} is needed for the security tests on Linux`);
});

// ---- fake secrets, made at run time
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (buf) => {
  let n = BigInt(`0x${Buffer.from(buf).toString('hex')}`);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of buf) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
};
function fakeKeypair() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return Buffer.concat([seed, pub]);
}
const FAKE = {
  claude: ['sk', 'ant', 'api03', 'x'.repeat(30)].join('-'),
  grok: `xai-${'y'.repeat(30)}`,
  telegram: `${'98765432'}1:AA${'z'.repeat(33)}`,
  apikey: `https://mainnet.helius-rpc.com/?api${'-'}key=${'1234abcd-'.repeat(3)}`,
  envLine: `HELIUS_API${'_'}KEY=real-looking-value-123`,
  unlock: ['LIVE_TRADING_UNLOCK', 'I-ACCEPT-REAL-MONEY-RISK'].join('='),
};

function cloneWithHook() {
  const dir = path.join(tmp('sec-clone-'), 'repo');
  execFileSync('git', ['clone', '-q', REPO, dir]);
  // The clone must test the files in this working copy (they may not be committed yet).
  for (const f of ['.gitignore', 'tools/security/secret-scan.mjs', 'tools/security/hooks/pre-commit']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  }
  fs.chmodSync(path.join(dir, 'tools/security/hooks/pre-commit'), 0o755);
  git(dir, 'config', 'core.hooksPath', 'tools/security/hooks');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'add', '-A');
  // --allow-empty: once the tools are committed, the clone already has them and nothing changes
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'working copy of the security tools');
  return dir;
}
function tryCommit(dir, msg) {
  try {
    git(dir, 'commit', '-q', '-m', msg);
    return { committed: true };
  } catch (e) {
    return { committed: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

// ---------------------------------------------------------------- the scanner

test('scanner: finds every kind of fake secret', () => {
  const kp = fakeKeypair();
  const cases = [
    ['k.json', JSON.stringify(Array.from(kp)), /number list/],
    ['notes.txt', `phantom: ${b58(kp)}`, /base58/],
    ['a.txt', FAKE.claude, /Claude/],
    ['b.txt', FAKE.grok, /Grok/],
    ['c.txt', FAKE.telegram, /Telegram/],
    ['d.txt', FAKE.apikey, /api-key/],
    ['e.txt', FAKE.envLine, /filled-in \.env/],
    ['f.txt', FAKE.unlock, /unlock phrase/],
  ];
  for (const [name, text, re] of cases) {
    const hits = scanText(name, text);
    assert.ok(hits.some((h) => re.test(h)), `${name}: ${hits.join('; ')}`);
  }
});

test('scanner: flags secret file names, including .env.local and bot-wallet backups', () => {
  for (const n of ['.env', '.env.local', '.env.production', 'sub/.env', 'bot-wallet.json', 'bot-wallet-old.json', 'bot-wallet.backup.json', 'bot-wallet (1).json', 'bot-wallet.json.bak', 'id.key', 'cert.pem', 'data/state.json', 'ai-history.json']) {
    assert.ok(scanText(n, '').length > 0, n);
  }
  for (const n of ['.env.example', 'src/wallet.js', 'test/wallet.test.js', 'README.md']) assert.deepEqual(scanText(n, ''), [], n);
});

test('scanner: real transaction signatures and the bot\'s own fake test tokens are not flagged', () => {
  const sig = b58(crypto.randomBytes(64)); // a signature is 64 random bytes, not a keypair
  assert.equal(isSolanaKeypair(Buffer.from(crypto.randomBytes(64))), false);
  assert.deepEqual(scanText('fixture.json', `{"signature":"${sig}"}`), []);
  assert.deepEqual(scanText('t.js', "const TOKEN = '123456789:AAHfakeTokenFakeTokenFakeToken12';"), []);
  assert.deepEqual(scanText('.env.example', 'HELIUS_API_KEY=\nAI_API_KEY=\n'), []);
});

test('scanner: the project files, what is staged and the whole git history are clean', NEEDS_GIT, () => {
  const folder = scanFolder(REPO);
  assert.deepEqual(folder.hits, []);
  assert.ok(folder.scanned > 60);
  assert.deepEqual(scanStaged(REPO).hits, []);
  const hist = scanHistory(REPO);
  assert.deepEqual(hist.hits, []);
  assert.ok(hist.scanned >= 62);
});

// ---------------------------------------------------------------- .gitignore

test('.gitignore: every secret-file pattern is ignored; .env.example and the code are not', NEEDS_GIT, () => {
  const ignored = ['.env', '.env.local', '.env.production', 'bot-wallet.json', 'bot-wallet-old.json', 'bot-wallet.backup.json', 'bot-wallet (1).json', 'bot-wallet.json.bak', 'my.key', 'id.pem', 'data/state.json', 'ai-history.json', 'alex-bot.zip', 'alex-bot-v4.7.0.bundle', 'backups/x.zip', 'alex-bot.log'];
  for (const f of ignored) {
    let ok = true;
    try {
      git(REPO, 'check-ignore', '-q', '--no-index', f);
    } catch {
      ok = false;
    }
    assert.ok(ok, `should be ignored: ${f}`);
  }
  for (const f of ['.env.example', 'src/wallet.js', 'package.json', 'tools/security/secret-scan.mjs']) {
    assert.throws(() => git(REPO, 'check-ignore', '-q', '--no-index', f), undefined, `must not be ignored: ${f}`);
  }
});

// ---------------------------------------------------------------- the pre-commit hook

test('pre-commit: every fake secret file is blocked, even when forced past .gitignore', NEEDS_GIT, () => {
  const dir = cloneWithHook();
  const kp = fakeKeypair();
  const files = {
    '.env': FAKE.envLine,
    '.env.local': 'X=1',
    'bot-wallet.json': JSON.stringify(Array.from(kp)),
    'bot-wallet-old.json': JSON.stringify(Array.from(fakeKeypair())),
    'my.key': 'secret',
    'data/state.json': '{}',
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
    git(dir, 'add', '-f', name);
    const r = tryCommit(dir, `try ${name}`);
    assert.equal(r.committed, false, `${name} was committed`);
    assert.match(r.output, /commit blocked/);
    git(dir, 'reset', '-q', '--', name);
    fs.rmSync(path.join(dir, name), { force: true });
  }
});

test('pre-commit: a secret pasted inside an ordinary file is blocked', NEEDS_GIT, () => {
  const dir = cloneWithHook();
  for (const text of [`key: ${b58(fakeKeypair())}`, FAKE.claude, FAKE.telegram, FAKE.unlock]) {
    fs.writeFileSync(path.join(dir, 'notes.md'), `# notes\n${text}\n`);
    git(dir, 'add', 'notes.md');
    assert.equal(tryCommit(dir, 'notes').committed, false, text.slice(0, 10));
  }
});

test('pre-commit: a normal change still commits', NEEDS_GIT, () => {
  const dir = cloneWithHook();
  fs.writeFileSync(path.join(dir, 'notes.md'), '# notes\nnothing secret here\n');
  git(dir, 'add', 'notes.md');
  assert.equal(tryCommit(dir, 'clean').committed, true);
});

// ---------------------------------------------------------------- backups

test('backups: written outside the project, scanned, and equal to the tracked files', NEEDS_GIT_UNZIP, () => {
  const out = tmp('sec-backups-');
  const r = makeBackup({ repo: REPO, outDir: out, ref: 'v4.7.0', stamp: 'test' });
  assert.equal(r.ok, true, r.hits.join('; '));
  assert.ok(!fs.realpathSync(r.zip).startsWith(fs.realpathSync(REPO)));
  const listed = execFileSync('unzip', ['-Z1', r.zip], { encoding: 'utf8' }).split('\n').filter((l) => l && !l.endsWith('/')).map((l) => l.replace(/^alex-bot\//, '')).sort();
  const tracked = git(REPO, 'ls-tree', '-r', '--name-only', 'v4.7.0').split('\n').filter(Boolean).sort();
  assert.deepEqual(listed, tracked, 'the zip holds exactly the tracked v4.7.0 files');
  assert.deepEqual(scanZip(r.zip).hits, []);
  assert.deepEqual(scanBundle(r.bundle).hits, []);
});

test('backups: the zip holds the exact committed bytes, whatever core.autocrlf says (Git for Windows sets it)', NEEDS_GIT_UNZIP, () => {
  const dir = cloneWithHook();
  git(dir, 'config', 'core.autocrlf', 'true'); // as Git for Windows' system settings do
  const out = tmp('sec-backups-');
  const r = makeBackup({ repo: dir, outDir: out, stamp: 'eol' });
  assert.equal(r.ok, true, r.hits.join('; '));
  for (const f of ['package.json', 'src/trader.js', 'README.md', 'Start Alex Bot.bat']) {
    const inZip = execFileSync('unzip', ['-p', r.zip, `alex-bot/${f}`]);
    const committed = execFileSync('git', ['-C', dir, 'show', `HEAD:${f}`]);
    assert.ok(inZip.equals(committed), `${f} in the zip differs from the commit (line endings converted)`);
  }
});

test('backups: refused inside the project folder', () => {
  assert.throws(() => makeBackup({ repo: REPO, outDir: path.join(REPO, 'backups'), stamp: 'x' }), /inside the project folder/);
  fs.rmSync(path.join(REPO, 'backups'), { recursive: true, force: true });
});

test('backups: an archive that contains a secret is rejected and deleted', NEEDS_GIT_UNZIP, () => {
  const dir = cloneWithHook();
  fs.writeFileSync(path.join(dir, 'leak.txt'), FAKE.telegram);
  git(dir, 'add', 'leak.txt');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'a leak that skipped the hook');
  const out = tmp('sec-backups-');
  const r = makeBackup({ repo: dir, outDir: out, stamp: 'leak' });
  assert.equal(r.ok, false);
  assert.ok(r.hits.some((h) => /zip: Telegram/.test(h)));
  assert.ok(r.hits.some((h) => /bundle: Telegram/.test(h)));
  assert.deepEqual(fs.readdirSync(out), [], 'both files deleted');
});

// ---------------------------------------------------------------- separation from the bot

test('separation: the bot never loads anything from tools/, and npm scripts are unchanged', () => {
  for (const f of fs.readdirSync(path.join(REPO, 'src'), { recursive: true })) {
    if (!/\.(js|html|css|json)$/.test(f)) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(REPO, 'src', f), 'utf8'), /tools\//, f);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node test/run.mjs'); // R1: the no-live tripwire launcher (approved change)
  assert.equal(pkg.scripts.start, 'node src/app.js');
  assert.doesNotMatch(fs.readFileSync(path.join(REPO, 'Start Alex Bot.bat'), 'utf8'), /tools/);
  for (const f of fs.readdirSync(path.join(REPO, 'tools', 'security'), { recursive: true })) {
    if (!f.endsWith('.mjs')) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(REPO, 'tools', 'security', f), 'utf8'), /from '(\.\.\/)+src\//, `${f} must not import the bot`);
  }
});

// ---------------------------------------------------------------- Chrome network trap

test('chrome trap: an outside request is caught and refused, a local one works (real Chrome)', { timeout: 90_000, skip: cannotRun({ linuxOnly: 'the trap starts Linux Chrome ("google-chrome") with a Linux temp folder' }) }, async () => {
  const r = await selfCheck();
  assert.equal(r.probeCaught, true, 'the trap saw the outside request');
  assert.equal(r.pageSaw, 'outside blocked', 'the page saw it fail');
  assert.equal(r.local, true, 'localhost still works');
  assert.equal(r.ok, true);
});

test('chrome trap: the flags send everything to the trap and switch off name lookups', () => {
  const f = chromeNetworkFlags(1234);
  assert.ok(f.includes('--proxy-server=http://127.0.0.1:1234'));
  assert.ok(f.some((x) => x.startsWith('--host-resolver-rules=MAP * ~NOTFOUND')));
  assert.ok(f.includes('--disable-background-networking'));
  assert.ok(f.includes('--disable-quic'));
});

test('chrome trap: a browser that resets a refused tunnel at once is still recorded and refused, without an uncaught error (found 30 Nov)', async () => {
  const uncaught = [];
  const onErr = (e) => uncaught.push(e.code ?? e.message);
  process.on('uncaughtException', onErr);
  const trap = await startTrap();
  try {
    const replies = [];
    for (let i = 0; i < 50; i++) {
      await new Promise((res) => {
        const s = net.connect(trap.port, '127.0.0.1', () => {
          s.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
          // Odd runs reset the tunnel at once. Windows throws away bytes not yet delivered when a
          // socket is reset, so there the reset waits until the trap has the request (it records and
          // refuses it in the same step); the trap still meets the reset while refusing.
          const reset = () => setImmediate(() => { s.resetAndDestroy(); res(); });
          if (i % 2 && process.platform !== 'win32') reset();
          else if (i % 2) {
            const seen = trap.caught.length;
            const wait = () => (trap.caught.length > seen ? reset() : setImmediate(wait));
            wait();
          }
        });
        s.on('data', (d) => { replies.push(String(d)); s.destroy(); res(); });
        s.on('error', res);
      });
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(trap.caught.length, 50, 'every tunnel recorded');
    assert.ok(replies.length >= 1 && replies.every((r) => r.startsWith('HTTP/1.1 403')), 'refused');
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onErr);
    await trap.close().catch(() => {});
  }
});
