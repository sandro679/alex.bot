import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as b58 from '../src/base58.js';
import { keypairFromSecret, generateKeypair, parseSecret, secretToBase58, signTransaction, loadOrCreateKeypair } from '../src/wallet.js';
import { buildUnsignedTx, verifySignatureAt, tmpDir } from './helpers.js';

test('base58 matches known vectors', () => {
  assert.equal(b58.encode(Buffer.from('Hello World!')), '2NEpo7TZRRrLZSi2U');
  assert.deepEqual(b58.decode('11111111111111111111111111111111'), new Uint8Array(32));
  assert.equal(b58.encode(new Uint8Array(32)), '11111111111111111111111111111111');
  assert.equal(b58.decode('So11111111111111111111111111111111111111112').length, 32);
  assert.ok(b58.isAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'));
  assert.ok(!b58.isAddress('hello'));
  assert.ok(!b58.isAddress('0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl'));
  for (let i = 0; i < 50; i++) {
    const bytes = crypto.randomBytes(1 + (i % 40));
    if (i % 7 === 0) bytes[0] = 0;
    assert.deepEqual(b58.decode(b58.encode(bytes)), new Uint8Array(bytes));
  }
});

test('ed25519 keypair matches the RFC 8032 test vector', () => {
  const seed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
  const pub = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex');
  const kp = keypairFromSecret(Buffer.concat([seed, pub]));
  assert.equal(kp.address, b58.encode(pub));
  const sig = crypto.sign(null, Buffer.alloc(0), kp.privateKey).toString('hex');
  assert.equal(sig, 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
});

test('secret keys round-trip through Phantom (base58) and solana-keygen (JSON) formats', () => {
  const kp = generateKeypair();
  assert.equal(keypairFromSecret(parseSecret(secretToBase58(kp))).address, kp.address);
  assert.equal(keypairFromSecret(parseSecret(JSON.stringify(Array.from(kp.secretKey)))).address, kp.address);
  const broken = Uint8Array.from(kp.secretKey);
  broken[40] ^= 1;
  assert.throws(() => keypairFromSecret(broken), /damaged/);
  assert.throws(() => keypairFromSecret(new Uint8Array(32)), /64 bytes/);
});

test('wallet file is created once, private to the user, and reloaded', () => {
  const file = path.join(tmpDir(), 'w.json');
  const a = loadOrCreateKeypair(file);
  assert.equal(a.created, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const b = loadOrCreateKeypair(file);
  assert.equal(b.created, false);
  assert.equal(b.keypair.address, a.keypair.address);
});

test('signs a v0 transaction where the bot is the fee payer', () => {
  const kp = generateKeypair();
  const { base64 } = buildUnsignedTx([kp.address]);
  const { signed, signerIndex, txid } = signTransaction(base64, kp);
  assert.equal(signerIndex, 0);
  assert.ok(verifySignatureAt(signed, 0, kp.publicKey));
  assert.equal(b58.decode(txid).length, 64);
});

test('signs a legacy transaction', () => {
  const kp = generateKeypair();
  const { base64 } = buildUnsignedTx([kp.address], { legacy: true });
  assert.ok(verifySignatureAt(signTransaction(base64, kp).signed, 0, kp.publicKey));
});

test('partially signs when someone else (e.g. a Jupiter market maker) signs first', () => {
  const kp = generateKeypair();
  const other = generateKeypair();
  const { base64 } = buildUnsignedTx([other.address, kp.address]);
  const { signed, signerIndex, txid } = signTransaction(base64, kp);
  assert.equal(signerIndex, 1);
  assert.equal(txid, null);
  assert.ok(verifySignatureAt(signed, 1, kp.publicKey));
  const raw = Buffer.from(signed, 'base64');
  assert.ok(raw.subarray(1, 65).every((b) => b === 0), 'other signer slot left empty');
});

test('refuses to sign transactions that are not for the bot wallet, or v1 transactions', () => {
  const kp = generateKeypair();
  const stranger = generateKeypair();
  assert.throws(() => signTransaction(buildUnsignedTx([stranger.address]).base64, kp), /not for the bot wallet/);
  const v1 = Buffer.from(buildUnsignedTx([kp.address]).base64, 'base64');
  v1[0] = 0x81;
  assert.throws(() => signTransaction(v1.toString('base64'), kp), /v1/);
  assert.throws(() => signTransaction('', kp));
});
