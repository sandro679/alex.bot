// R1.3 state preservation (S1–S5, W1, 7a–7e). Saved state that can't be trusted is never rewritten,
// renamed or deleted:
// - S1 unreadable, S2 missing with recoverable files (backups, .broken, temp, preserved), S4 a bad
//   structure: safe stop (no trading in either mode, nothing written).
// - S5 damaged live entries: the exact original bytes are copied first (unique 'wx' file, fsync,
//   read-back, folder fsync where supported), then the entries move to state.quarantine with the
//   original embedded ({ base64, sha256, size }); the save goes ahead only if state.json is still
//   exactly what was read (7a–7d), and the saved copy is checked after (7e).
// The parsed quarantine copy is only a convenience: JSON keeps the last of duplicate keys and loses
// digits past 2^53. The original bytes (external file + embedded copy) are the authoritative record.
// Durability limits (documented): a process crash always leaves an exact copy; after an OS crash or
// power loss Linux guarantees the preserved file first, Windows doesn't guarantee its name (the
// embedded copy covers it); a drive that ignores flushes defeats any guarantee. R1.3 does not prevent
// concurrent writers: a change between the last comparison and the rename can't be detected.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBot } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { Store, structureProblem } from '../src/store.js';
import { preserveOriginal, preservedName } from '../src/preserve.js';
import * as W from '../src/wallet-identity.js';
import { waitFor, tmpDir, quietLog, randomAddress } from './helpers.js';
import { createFakeWorld } from './fakeworld.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Every file under `dir` (relative path → SHA-256). */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = sha(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const goodLive = (mint) => ({ mint, symbol: 'G', decimals: 6, amount: '1000000', costSol: 0.1, peakSol: 0.1, realizedSol: 0, source: 'nobody', openedAt: 1_700_000_000_000, buyTx: 'good_buy', boughtSol: 0.1 });

/** A saved state with damaged live entries, written with tricky bytes (duplicate keys, a number past 2^53, escapes). */
function trickyState() {
  const BAD = randomAddress();
  const BAD2 = randomAddress();
  const GOOD = randomAddress();
  const raw = `{\n  "mode": "practice",\n  "positions": {\n    "practice": {},\n    "live": {\n      "${BAD}": { "mint": "${BAD}", "amount": 12345678901234567891, "amount": 5, "decimals": 6, "costSol": 0.1, "openedAt": 1, "note": "caf\\u00e9   spaced" },\n      "${BAD2}": "just a string",\n      "${GOOD}": ${JSON.stringify(goodLive(GOOD))}\n    }\n  }\n}\n`;
  return { raw: Buffer.from(raw, 'utf8'), BAD, BAD2, GOOD };
}

async function bootIn(world, dataDir, walletFile = path.join(dataDir, '..', 'w.json')) {
  const config = loadConfig({ env: { ...world.env, DATA_DIR: dataDir, WALLET_FILE: walletFile }, envFile: null });
  return startBot(config, { log: quietLog });
}

// ---------------------------------------------------------------- S1–S4: safe stop

for (const [name, setup, reason] of [
  ['ST1: an unreadable state.json', (d) => fs.writeFileSync(path.join(d, 'state.json'), '{ "mode": "practice", "positions": { brok'), 'unreadable'],
  ['ST2: state.json missing, a daily backup exists', (d) => (fs.mkdirSync(path.join(d, 'backups')), fs.writeFileSync(path.join(d, 'backups', 'state-2026-11-01.json'), '{"positions":{"live":{}}}')), 'missing'],
  ['ST2: state.json missing, a .broken file exists', (d) => fs.writeFileSync(path.join(d, 'state.json.broken-1700000000000'), 'x'), 'missing'],
  ['ST2: state.json missing, a temp file from an interrupted save exists', (d) => fs.writeFileSync(path.join(d, 'state.json.tmp'), '{}'), 'missing'],
  ['ST4: "positions.live" is not an object', (d) => fs.writeFileSync(path.join(d, 'state.json'), '{"positions":{"live":[1,2]}}'), 'malformed-structure'],
  ['ST4: a practice position is not an object', (d) => fs.writeFileSync(path.join(d, 'state.json'), '{"positions":{"practice":{"x":"y"},"live":{}}}'), 'malformed-structure'],
]) {
  test(`${name}: safe stop: nothing traded, nothing written, renamed or deleted; the owner is told`, async () => {
    const world = await createFakeWorld();
    const dataDir = tmpDir();
    try {
      setup(dataDir);
      const before = snapshot(dataDir);
      await assert.rejects(bootIn(world, dataDir), (e) => {
        assert.equal(e.safeStop.reason, reason);
        return true;
      });
      assert.deepEqual(snapshot(dataDir), before, 'every file exactly as it was; nothing added');
      const msg = world.sent.find((m) => /Alex Bot stopped safely/.test(m.text));
      assert.ok(msg, 'told directly');
      assert.match(msg.text, /Nothing is traded \(practice or live\)/);
      assert.ok(!world.sent.some((m) => /Bot started/.test(m.text)), 'never started');
      assert.equal(world.jupiterCalls?.length ?? 0, 0);
    } finally {
      world.close();
    }
  });
}

test('ST3: a genuine first install (no state, no backups) starts normally', async () => {
  const world = await createFakeWorld();
  const dataDir = tmpDir();
  try {
    const bot = await bootIn(world, dataDir);
    await waitFor(() => world.sent.some((m) => /Bot started/.test(m.text)), { what: 'started' });
    assert.equal(bot.store.safeStop, null);
    await bot.stop();
    assert.ok(fs.existsSync(path.join(dataDir, 'state.json')));
  } finally {
    world.close();
  }
});

test('structure checks: what is a safe stop and what is a quarantine', () => {
  assert.equal(structureProblem({ positions: { live: { a: 'x' }, practice: {} } }), null, 'a damaged live entry: quarantine, not a safe stop');
  assert.match(structureProblem([]), /not a JSON object/);
  assert.match(structureProblem({ positions: [] }), /positions/);
  assert.equal(structureProblem({}), null);
});

// ---------------------------------------------------------------- S5: preserve, quarantine, checked save

test('ST5a: the exact original bytes are kept (preserved file + embedded copy, same SHA-256 and size), through saves and restarts; the parsed copy follows JSON.parse', async () => {
  const world = await createFakeWorld();
  const dataDir = tmpDir();
  const walletFile = path.join(tmpDir(), 'w.json');
  try {
    const { raw, BAD, BAD2, GOOD } = trickyState();
    fs.writeFileSync(path.join(dataDir, 'state.json'), raw);
    const check = (s) => {
      const files = fs.readdirSync(path.join(dataDir, 'preserved'));
      assert.equal(files.length, 1, 'one preserved copy');
      const kept = fs.readFileSync(path.join(dataDir, 'preserved', files[0]));
      assert.ok(kept.equals(raw), 'the preserved file is the original, byte for byte');
      const [batch] = s.quarantine.batches;
      assert.equal(batch.sha256, sha(raw));
      assert.equal(batch.size, raw.length);
      assert.equal(batch.file, `preserved/${files[0]}`);
      const embedded = Buffer.from(batch.original.base64, 'base64');
      assert.ok(embedded.equals(raw), 'the embedded copy decodes to the original');
      assert.equal(batch.original.sha256, sha(raw));
      assert.equal(batch.original.size, raw.length);
      // The parsed copy is what JSON.parse gives (the last duplicate key wins), never "both" keys.
      const parsed = JSON.parse(raw.toString()).positions.live;
      assert.deepEqual(batch.live, { [BAD]: parsed[BAD], [BAD2]: parsed[BAD2] });
      assert.equal(batch.live[BAD].amount, 5);
      assert.equal(s.positions.live[BAD], undefined);
      assert.equal(s.positions.live[BAD2], undefined);
      assert.ok(s.positions.live[GOOD], 'the good live entry stays');
    };
    let bot = await bootIn(world, dataDir, walletFile);
    const st = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    check(st());
    assert.ok(bot.store.data.walletHold.reasons.includes('malformed-positions'));
    bot.store.data.paused = true;
    bot.store.saveNow();
    bot.store.saveNow();
    check(st());
    await bot.stop();
    bot = await bootIn(world, dataDir, walletFile); // a restart: the (now valid) state keeps the quarantine
    check(st());
    assert.ok(bot.store.data.walletHold.reasons.includes('malformed-positions'), 'the hold stays');
    assert.equal(bot.trader.state.mode, 'practice');
    await bot.stop();
    check(st());
    assert.match(world.sent.find((m) => /Bot started/.test(m.text)).text, /some saved live positions were damaged; the exact original was preserved/);
  } finally {
    world.close();
  }
});

test('ST5b: if the preserved copy can\'t be written (data/preserved is in the way), safe stop: state.json is unchanged byte for byte', async () => {
  const world = await createFakeWorld();
  const dataDir = tmpDir();
  try {
    const { raw } = trickyState();
    fs.writeFileSync(path.join(dataDir, 'state.json'), raw);
    fs.writeFileSync(path.join(dataDir, 'preserved'), 'a file where the folder should be'); // fails even as root
    const before = snapshot(dataDir);
    await assert.rejects(bootIn(world, dataDir), (e) => e.safeStop?.reason === 'preserve-failed');
    assert.ok(fs.readFileSync(path.join(dataDir, 'state.json')).equals(raw));
    assert.deepEqual(snapshot(dataDir), before, 'nothing written, renamed or deleted');
    assert.ok(world.sent.some((m) => /couldn't keep an exact copy/.test(m.text)));
  } finally {
    world.close();
  }
});

test('ST5c: a copy that reads back differently is refused (no quarantine, nothing written)', () => {
  const dir = tmpDir();
  const bytes = Buffer.from('{"a":1}');
  const ops = { ...fs, readFileSync: (p, ...r) => (p.includes('preserved') ? Buffer.from('{"a":2}') : fs.readFileSync(p, ...r)) };
  const r = preserveOriginal({ dataDir: dir, bytes, ops });
  assert.equal(r.ok, false);
  assert.equal(r.step, 'verify');
});

test('ST5d: daily backups and their pruning never touch data/preserved/', () => {
  const dir = tmpDir();
  const store = new Store(path.join(dir, 'state.json'), { log: quietLog });
  store.saveNow();
  fs.mkdirSync(path.join(dir, 'preserved'));
  fs.writeFileSync(path.join(dir, 'preserved', 'state-x-malformed.json'), 'original');
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  for (const d of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08']) fs.writeFileSync(path.join(dir, 'backups', `state-${d}.json`), '{}');
  const before = snapshot(path.join(dir, 'preserved'));
  store.backup('2026-11-27');
  assert.deepEqual(snapshot(path.join(dir, 'preserved')), before);
});

test('ST5e: only wallet-identity.js writes the quarantine, holds, markers and identity records; nothing deletes the quarantine', () => {
  for (const f of fs.readdirSync(SRC).filter((x) => x.endsWith('.js') && x !== 'wallet-identity.js')) {
    const s = fs.readFileSync(path.join(SRC, f), 'utf8');
    assert.doesNotMatch(s, /\.(quarantine|walletHold|walletRecovery|walletIdentity|walletHoldHistory)\s*=(?!=)|delete [a-zA-Z.]*\.(quarantine|walletHold|walletRecovery|walletIdentity)\b/, f);
  }
  const wi = fs.readFileSync(path.join(SRC, 'wallet-identity.js'), 'utf8');
  assert.doesNotMatch(wi, /delete [a-zA-Z.]*quarantine|batches\.(splice|pop|shift|length\s*=)/);
  const assigned = [...wi.matchAll(/\.batches\s*=(?!=)\s*([^;\n]*)/g)].map((m) => m[1].trim());
  assert.deepEqual([...new Set(assigned)], ['[]'], 'batches are only ever created empty, never replaced');
});

test('ST6: field upgrades are skipped for live positions (their records stay exactly as saved); practice ones are upgraded as before', async () => {
  const world = await createFakeWorld();
  const dataDir = tmpDir();
  try {
    const L = randomAddress();
    const P = randomAddress();
    const live = goodLive(L);
    delete live.boughtSol;
    const practice = { ...goodLive(P), buyTx: null };
    delete practice.boughtSol;
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ mode: 'practice', positions: { live: { [L]: live }, practice: { [P]: practice } } }));
    const bot = await bootIn(world, dataDir);
    await bot.stop();
    const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
    assert.deepEqual(s.positions.live[L], live, 'the live record is exactly as saved');
    assert.equal(s.positions.practice[P].boughtSol, practice.costSol, 'the practice record is upgraded, as before');
  } finally {
    world.close();
  }
});

// ---------------------------------------------------------------- PF-C: the preserved copy

const DIR_FD = -4242; // Windows only: stand-in handle for a folder (see recorder)

/** fs with a call log, for the order of operations and injected failures. */
function recorder({ fail = null } = {}) {
  const calls = [];
  const wrap = (name) => (...a) => {
    const what = `${name}(${typeof a[0] === 'string' ? path.basename(a[0]) : typeof a[0] === 'number' ? 'fd' : ''}${name === 'openSync' ? `,${a[1]}` : ''})`;
    calls.push(what);
    if (fail && fail(name, a, calls)) throw Object.assign(new Error(`injected ${name}`), { code: 'EIO' });
    // PF-D tests run the Linux path (platform: 'linux'). Windows can't fsync a folder, so there the
    // folder's open/fsync/close are simulated with a stand-in handle; every call is still recorded
    // and can still be made to fail above. On Linux and macOS the real calls run.
    if (process.platform === 'win32') {
      if (name === 'openSync' && a[1] === 'r' && fs.statSync(a[0]).isDirectory()) return DIR_FD;
      if ((name === 'fsyncSync' || name === 'closeSync') && a[0] === DIR_FD) return undefined;
    }
    return fs[name](...a);
  };
  const ops = {};
  for (const n of ['existsSync', 'mkdirSync', 'openSync', 'writeSync', 'writeFileSync', 'fsyncSync', 'closeSync', 'readFileSync', 'renameSync', 'unlinkSync']) ops[n] = wrap(n);
  return { ops, calls };
}

test('PF-D1: a new data/preserved/ on Linux: mkdir → fsync data/ → wx create → write → fsync file → close → read back → fsync data/preserved/', () => {
  const dir = path.join(tmpDir(), 'data');
  fs.mkdirSync(dir);
  const bytes = Buffer.from('{"x":1}');
  const { ops, calls } = recorder();
  const r = preserveOriginal({ dataDir: dir, bytes, platform: 'linux', ops, rand: () => 'abc' });
  assert.equal(r.ok, true);
  assert.equal(r.dirSync, 'done');
  const seq = calls.map((c) => c.replace(/state-[^,)]*/, 'FILE'));
  assert.deepEqual(seq, ['existsSync(preserved)', 'mkdirSync(preserved)', 'openSync(data,r)', 'fsyncSync(fd)', 'closeSync(fd)', 'openSync(FILE,wx)', 'writeSync(fd)', 'fsyncSync(fd)', 'closeSync(fd)', 'readFileSync(FILE)', 'openSync(preserved,r)', 'fsyncSync(fd)', 'closeSync(fd)']);
});

test('PF-D2: an existing data/preserved/: only data/preserved/ is fsynced', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'preserved'));
  const { ops, calls } = recorder();
  const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('x'), platform: 'linux', ops, rand: () => 'abc' });
  assert.equal(r.ok, true);
  assert.ok(!calls.includes('mkdirSync(preserved)'));
  assert.equal(calls.filter((c) => /^openSync\([^,]+,r\)$/.test(c)).length, 1);
  assert.ok(calls.includes('openSync(preserved,r)'));
});

test('PF-D3: on Linux a failure of either folder fsync is a stop (ok: false)', () => {
  for (const which of ['data', 'preserved']) {
    const dir = path.join(tmpDir(), 'data');
    fs.mkdirSync(dir);
    let dirFd = null;
    const { ops } = recorder({
      fail: (name, a, calls) => {
        if (name === 'openSync' && a[1] === 'r' && path.basename(a[0]) === which) dirFd = true;
        if (name === 'fsyncSync' && dirFd) return true;
        return false;
      },
    });
    const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('x'), platform: 'linux', ops, rand: () => crypto.randomBytes(4).toString('hex') });
    assert.equal(r.ok, false, which);
    assert.match(r.step, which === 'data' ? /folder/ : /folder-sync/);
  }
});

test('PF-W1: simulated Windows: no folder fsync is attempted; it is reported as unavailable, not a failure', () => {
  const dir = tmpDir();
  const { ops, calls } = recorder();
  const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('x'), platform: 'win32', ops, rand: () => 'abc' });
  assert.equal(r.ok, true);
  assert.equal(r.dirSync, 'unavailable');
  assert.ok(!calls.some((c) => /^openSync\([^,]+,r\)$/.test(c)), 'no folder opened for fsync');
});

test('PF-W2: simulated Windows: if the embedded copy does not match, it is refused (no quarantine; state unchanged)', () => {
  const bytes = Buffer.from('{"positions":{"live":{"k":"bad"}}}');
  const r = preserveOriginal({ dataDir: tmpDir(), bytes, platform: 'win32' });
  const data = { positions: { live: { k: 'bad' } } };
  const q = W.quarantineMalformed(data, ['k'], { preserved: { ...r, sha256: sha(Buffer.from('other')) }, original: bytes, now: 1 });
  assert.equal(q.ok, false);
  assert.deepEqual(data, { positions: { live: { k: 'bad' } } }, 'nothing moved');
});

test('PF-C1: a name collision: the existing file is untouched and a new name is used', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'preserved'));
  const names = ['aaaa', 'bbbb'];
  const taken = preservedName({ now: 5, pid: 7, rand: () => 'aaaa' });
  fs.writeFileSync(path.join(dir, 'preserved', taken), 'someone else');
  const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('mine'), now: 5, pid: 7, rand: () => names.shift() });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'preserved', taken), 'utf8'), 'someone else');
  assert.match(r.file, /bbbb/);
});

test('PF-C2: five collisions in a row: a stop (ok: false); every existing file untouched', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'preserved'));
  const taken = preservedName({ now: 5, pid: 7, rand: () => 'same' });
  fs.writeFileSync(path.join(dir, 'preserved', taken), 'x');
  const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('mine'), now: 5, pid: 7, rand: () => 'same' });
  assert.equal(r.ok, false);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'preserved')), [taken]);
  assert.equal(fs.readFileSync(path.join(dir, 'preserved', taken), 'utf8'), 'x');
});

test('PF-C3: a failure injected at each step (create, write, fsync, read-back, folder fsync) is a stop; nothing is ever overwritten', () => {
  for (const [step, fail] of [
    ['create', (n, a) => n === 'openSync' && a[1] === 'wx'],
    ['write', (n) => n === 'writeSync'],
    ['fsync', (n, a, calls) => n === 'fsyncSync' && calls.some((c) => c.startsWith('writeSync'))],
    ['verify', (n, a) => n === 'readFileSync'],
    ['folder-sync', (n, a, calls) => n === 'fsyncSync' && calls.some((c) => c.startsWith('readFileSync'))],
  ]) {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'preserved'));
    fs.writeFileSync(path.join(dir, 'preserved', 'earlier.json'), 'earlier');
    const { ops } = recorder({ fail });
    const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('x'), platform: 'linux', ops });
    assert.equal(r.ok, false, step);
    assert.equal(r.step, step);
    assert.equal(fs.readFileSync(path.join(dir, 'preserved', 'earlier.json'), 'utf8'), 'earlier');
  }
});

test('PF-C5: another writer creating the same name at the same moment: our wx open refuses it, the other file is untouched', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'preserved'));
  let raced = false;
  const ops = {
    ...fs,
    openSync: (p, flags, ...r) => {
      if (flags === 'wx' && !raced) {
        raced = true;
        fs.writeFileSync(p, 'the other writer');
      }
      return fs.openSync(p, flags, ...r);
    },
  };
  const r = preserveOriginal({ dataDir: dir, bytes: Buffer.from('mine'), ops });
  assert.equal(r.ok, true);
  const files = fs.readdirSync(path.join(dir, 'preserved')).sort();
  assert.equal(files.length, 2);
  assert.ok(files.some((f) => fs.readFileSync(path.join(dir, 'preserved', f), 'utf8') === 'the other writer'));
});

// ---------------------------------------------------------------- PF-C4 / PF-E3: interrupted saves (real kills)

function runChild(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'preserve-crash-child.mjs'), JSON.stringify(args)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let msg = null;
    let err = '';
    child.on('message', (m) => (msg = m));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code, signal) => resolve({ code, signal, msg, err }));
  });
}

for (const point of ['a', 'b', 'c']) {
  test(`PF-C4 / PF-E3 kill point (${point}): at least one exact copy of the original survives; nothing is overwritten; a restart continues safely`, async () => {
    const world = await createFakeWorld();
    const dataDir = tmpDir();
    const walletFile = path.join(tmpDir(), 'w.json');
    try {
      const { raw } = trickyState();
      const stateFile = path.join(dataDir, 'state.json');
      fs.writeFileSync(stateFile, raw);
      const r = await runChild({ env: world.env, dataDir, walletFile, point });
      const leftovers = Object.fromEntries(fs.readdirSync(dataDir).filter((f) => f.startsWith('state.json.tmp')).map((f) => [f, sha(fs.readFileSync(path.join(dataDir, f)))]));
      // Killed at this point and nowhere else: the child's last stderr line is its kill marker, and the
      // exit is a kill (Linux/macOS: signal SIGKILL; Windows: exit code 1 with no signal, how Windows
      // reports a process that killed itself).
      assert.ok(r.err.endsWith(`KILLED AT ${point}\n`), `killed at ${point} (${r.err.slice(0, 300)})`);
      if (process.platform === 'win32') assert.deepEqual([r.code, r.signal], [1, null], `killed at ${point} (Windows exit)`);
      else assert.equal(r.signal, 'SIGKILL', `killed at ${point} (${r.err.slice(0, 300)})`);
      const preserved = fs.readdirSync(path.join(dataDir, 'preserved'));
      assert.equal(preserved.length, 1, 'the preserved copy exists (made before the save)');
      const keptBytes = fs.readFileSync(path.join(dataDir, 'preserved', preserved[0]));
      assert.ok(keptBytes.equals(raw), 'and is the exact original');
      const now = fs.readFileSync(stateFile);
      if (point === 'c') {
        const q = JSON.parse(now.toString()).quarantine.batches[0];
        assert.ok(Buffer.from(q.original.base64, 'base64').equals(raw), 'the new state.json carries the exact original');
      } else assert.ok(now.equals(raw), 'state.json is still the exact original');
      // A restart: the original is preserved again under a new name (if state.json was still the
      // original); the earlier copy is untouched; the quarantine and the hold are in place.
      const bot = await bootIn(world, dataDir, walletFile);
      await bot.stop();
      const after = fs.readdirSync(path.join(dataDir, 'preserved'));
      assert.equal(after.length, point === 'c' ? 1 : 2);
      for (const f of after) assert.ok(fs.readFileSync(path.join(dataDir, 'preserved', f)).equals(raw));
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.ok(s.walletHold.reasons.includes('malformed-positions'));
      assert.ok(Buffer.from(s.quarantine.batches.at(-1).original.base64, 'base64').equals(raw));
      // The killed process's own temp file (point b) is never removed or changed (it may hold data);
      // the restart leaves no temp file of its own.
      const tmpsNow = Object.fromEntries(fs.readdirSync(dataDir).filter((f) => f.startsWith('state.json.tmp')).map((f) => [f, sha(fs.readFileSync(path.join(dataDir, f)))]));
      assert.deepEqual(tmpsNow, leftovers);
      if (point === 'b') assert.equal(Object.keys(leftovers).length, 1, 'the killed save left its temp file');
    } finally {
      world.close();
    }
  });
}

// ---------------------------------------------------------------- PF-E1, PF-E2: the two copies agree

test('PF-E1: the external file and the decoded embedded copy are the same bytes, with the same SHA-256 and size', () => {
  const dir = tmpDir();
  const { raw, BAD } = trickyState();
  const pres = preserveOriginal({ dataDir: dir, bytes: raw });
  const data = JSON.parse(raw.toString());
  const q = W.quarantineMalformed(data, [BAD], { preserved: pres, original: raw, now: 1 });
  assert.equal(q.ok, true);
  const ext = fs.readFileSync(path.join(dir, pres.file));
  const emb = Buffer.from(q.batch.original.base64, 'base64');
  assert.ok(ext.equals(emb) && emb.equals(raw));
  assert.equal(sha(ext), q.batch.original.sha256);
  assert.equal(ext.length, q.batch.original.size);
  assert.equal(W.embeddedMatches(q.batch.original, raw), true);
});

test('PF-E2 / PF-R6: if the saved copy is swapped right after the rename, the read-back catches it: safe stop, no further saves', async () => {
  const world = await createFakeWorld();
  const dataDir = tmpDir();
  const real = Store.prototype.saveNowChecked;
  try {
    const { raw } = trickyState();
    const stateFile = path.join(dataDir, 'state.json');
    fs.writeFileSync(stateFile, raw);
    const swapped = '{"mode":"practice","positions":{"live":{},"practice":{}},"note":"another writer"}';
    Store.prototype.saveNowChecked = function (...a) {
      real.apply(this, a);
      fs.writeFileSync(stateFile, swapped); // another writer, right after our rename
    };
    await assert.rejects(bootIn(world, dataDir), (e) => e.safeStop?.reason === 'preserve-failed' && /read back/.test(e.safeStop.detail));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fs.readFileSync(stateFile, 'utf8'), swapped, 'nothing written after the safe stop');
  } finally {
    Store.prototype.saveNowChecked = real;
    world.close();
  }
});

// ---------------------------------------------------------------- PF-R: state.json changed while starting (7a–7d)

function checkedStore() {
  const dir = tmpDir();
  const file = path.join(dir, 'state.json');
  const original = Buffer.from('{"mode":"practice","positions":{"live":{},"practice":{}}}');
  fs.writeFileSync(file, original);
  const store = new Store(file, { log: quietLog });
  store.data.quarantine = { v: 1, batches: [] };
  return { dir, file, original, store };
}

for (const platform of ['linux', 'win32']) {
  const tag = platform === 'win32' ? 'W' : '';
  test(`PF-R1${tag}: a newer state.json written by another program before the comparison: no save; the newer file stays byte for byte; our temp file is gone`, () => {
    const { dir, file, original, store } = checkedStore();
    const newer = Buffer.from('{"mode":"practice","newer":true}');
    fs.mkdirSync(path.join(dir, 'preserved'));
    fs.writeFileSync(path.join(dir, 'preserved', 'p.json'), original);
    const before = snapshot(path.join(dir, 'preserved'));
    assert.throws(() => store.saveNowChecked(original, { platform, beforeCompare: () => fs.writeFileSync(file, newer) }), (e) => e.code === 'STATE_CHANGED');
    assert.ok(fs.readFileSync(file).equals(newer));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp')), []);
    assert.deepEqual(snapshot(path.join(dir, 'preserved')), before);
  });

  test(`PF-R2${tag}: state.json deleted before the comparison: no save; it stays missing`, () => {
    const { dir, file, original, store } = checkedStore();
    assert.throws(() => store.saveNowChecked(original, { platform, beforeCompare: () => fs.rmSync(file) }), (e) => e.code === 'STATE_CHANGED');
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('PF-R3: the file changes during the comparison read: mismatch, no save', () => {
  const { file, original, store } = checkedStore();
  const ops = { ...fs, readFileSync: (p, ...r) => (p === file ? Buffer.concat([fs.readFileSync(p), Buffer.from(' ')]) : fs.readFileSync(p, ...r)) };
  assert.throws(() => store.saveNowChecked(original, { ops }), (e) => e.code === 'STATE_CHANGED');
  assert.ok(fs.readFileSync(file).equals(original));
});

test('PF-R4: no change (control): the save goes ahead', () => {
  const { file, original, store } = checkedStore();
  store.saveNowChecked(original);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).quarantine, { v: 1, batches: [] });
});

test('PF-R5: a state.json.tmp from another writer is never touched (our temp file has a unique name)', () => {
  const { dir, file, original, store } = checkedStore();
  fs.writeFileSync(path.join(dir, 'state.json.tmp'), 'theirs');
  store.saveNowChecked(original);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json.tmp'), 'utf8'), 'theirs');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).quarantine);
});
