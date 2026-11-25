// Secret scanner for the Alex Bot repository. Development tool only: the bot never loads it,
// and it imports nothing from src/. It runs before every commit (hooks/pre-commit) and on
// every backup archive (make-backup.mjs).
//
//   node tools/security/secret-scan.mjs <folder>          files on disk
//   node tools/security/secret-scan.mjs --staged <repo>   what is staged for the next commit
//   node tools/security/secret-scan.mjs --git <repo>      every file in the whole git history
//   node tools/security/secret-scan.mjs --zip <file.zip>  the contents of a zip archive
//   node tools/security/secret-scan.mjs --bundle <file>   every file in a git bundle
// Exit code 0 = clean, 1 = something looks like a secret (each hit is listed), 2 = could not scan.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// File names that must never be committed or archived.
export const SECRET_NAMES = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /(^|\/)bot-wallet[^/]*$/,
  /\.(key|pem)$/,
  /(^|\/)data\//,
  /(^|\/)ai-history[^/]*\.json$/,
];

const PATTERNS = [
  ['Claude API key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['Grok API key', /xai-[A-Za-z0-9]{20,}/g],
  ['Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g],
  ['api-key value in a URL', /api-key=[A-Za-z0-9-]{16,}/gi],
  ['filled-in .env secret', /^(HELIUS_API_KEY|JUPITER_API_KEY|AI_API_KEY|TELEGRAM_BOT_TOKEN)=[^\s#]+/gm],
  ['live-trading unlock phrase', /LIVE_TRADING_UNLOCK\s*=\s*I-ACCEPT/g],
];

// Fake tokens the bot's own tests use on purpose.
const ALLOWED = [/^123456789:AAH(fake|wrong)/i];

// ---- an exact check for Solana keys: 64 bytes whose second half is the public key of the first
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
export function isSolanaKeypair(bytes) {
  if (!bytes || bytes.length !== 64) return false;
  try {
    const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(bytes.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
    const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
    return Buffer.from(bytes.subarray(32)).equals(pub);
  } catch {
    return false;
  }
}

/** Every reason this file (name + text) looks like a secret. */
export function scanText(name, text) {
  const hits = [];
  const n = name.replace(/\\/g, '/');
  if (SECRET_NAMES.some((re) => re.test(n))) hits.push(`secret file name: ${n}`);
  for (const [what, re] of PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (ALLOWED.some((a) => a.test(m[0]))) continue;
      hits.push(`${what} in ${n}: ${m[0].slice(0, 12)}…`);
    }
  }
  for (const m of text.matchAll(/\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g)) {
    const nums = JSON.parse(m[0]);
    if (nums.every((x) => x <= 255) && isSolanaKeypair(Uint8Array.from(nums))) hits.push(`Solana private key (number list) in ${n}`);
  }
  for (const m of text.matchAll(/\b[1-9A-HJ-NP-Za-km-z]{86,90}\b/g)) {
    if (isSolanaKeypair(b58decode(m[0]))) hits.push(`Solana private key (base58) in ${n}: ${m[0].slice(0, 6)}…`);
  }
  return hits;
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push([path.relative(base, p), p]);
  }
  return out;
}

const git = (repo, args, opts = {}) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 28, ...opts });

export function scanFolder(dir) {
  const files = walk(dir);
  return { scanned: files.length, hits: files.flatMap(([rel, p]) => scanText(rel, fs.readFileSync(p).toString('utf8'))) };
}

export function scanStaged(repo) {
  const entries = git(repo, ['ls-files', '-s', '-z']).toString('utf8').split('\0').filter(Boolean);
  const hits = [];
  for (const e of entries) {
    const [meta, name] = e.split('\t');
    const sha = meta.split(' ')[1];
    hits.push(...scanText(name, git(repo, ['cat-file', 'blob', sha]).toString('utf8')));
  }
  return { scanned: entries.length, hits };
}

export function scanHistory(repo) {
  const lines = git(repo, ['rev-list', '--all', '--objects']).toString('utf8').trim().split('\n').filter(Boolean);
  const done = new Set();
  const hits = [];
  for (const l of lines) {
    const i = l.indexOf(' ');
    if (i < 0) continue;
    const sha = l.slice(0, i);
    const name = l.slice(i + 1);
    if (done.has(`${sha} ${name}`)) continue;
    if (git(repo, ['cat-file', '-t', sha]).toString().trim() !== 'blob') continue;
    done.add(`${sha} ${name}`);
    hits.push(...scanText(name, git(repo, ['cat-file', 'blob', sha]).toString('utf8')));
  }
  return { scanned: done.size, hits };
}

export function scanZip(file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-zip-'));
  try {
    execFileSync('unzip', ['-q', file, '-d', tmp]);
    return scanFolder(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function scanBundle(file) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-bundle-'));
  try {
    execFileSync('git', ['clone', '-q', '--mirror', file, tmp]);
    return scanHistory(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [mode, target] = process.argv.slice(2);
  let r;
  try {
    if (mode === '--staged') r = scanStaged(target);
    else if (mode === '--git') r = scanHistory(target);
    else if (mode === '--zip') r = scanZip(target);
    else if (mode === '--bundle') r = scanBundle(target);
    else if (mode && fs.existsSync(mode)) r = scanFolder(mode);
    else {
      console.error('Usage: secret-scan.mjs <folder> | --staged <repo> | --git <repo> | --zip <file> | --bundle <file>');
      process.exit(2);
    }
  } catch (e) {
    console.error(`secret scan could not run: ${e.message}`);
    process.exit(2);
  }
  console.log(`secret scan: ${r.scanned} files, ${r.hits.length} hit(s)`);
  for (const h of r.hits) console.log(`  HIT ${h}`);
  process.exit(r.hits.length ? 1 : 0);
}
