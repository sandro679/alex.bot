// The bot's own Solana wallet: create / load the keypair and sign swap transactions.
// Uses Node's built-in ed25519 crypto, so no outside packages touch your private key.

import crypto from 'node:crypto';
import fs from 'node:fs';
import * as b58 from './base58.js';

// DER prefix that wraps a raw 32-byte ed25519 seed as a PKCS#8 private key.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Build a keypair from Solana's 64-byte secret key (32-byte seed + 32-byte public key). */
export function keypairFromSecret(secret) {
  const secretKey = Uint8Array.from(secret);
  if (secretKey.length !== 64) {
    throw new Error(`A Solana secret key is 64 bytes, this one is ${secretKey.length} bytes`);
  }
  const seed = Buffer.from(secretKey.subarray(0, 32));
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (!Buffer.from(secretKey.subarray(32)).equals(publicKey)) {
    throw new Error('This secret key is damaged: its two halves do not match');
  }
  return {
    address: b58.encode(publicKey),
    publicKey: new Uint8Array(publicKey),
    secretKey,
    privateKey,
  };
}

export function generateKeypair() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return keypairFromSecret(Buffer.concat([seed, pub]));
}

/** Accepts a Phantom-style base58 private key or a solana-keygen JSON array. */
export function parseSecret(text) {
  const t = String(text).trim();
  if (t.startsWith('[')) return Uint8Array.from(JSON.parse(t));
  return b58.decode(t);
}

export function loadKeypair(file) {
  return keypairFromSecret(parseSecret(fs.readFileSync(file, 'utf8')));
}

/** Saves in solana-keygen format, readable only by your user. Never overwrites an existing file. */
export function saveKeypair(file, kp) {
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600, flag: 'wx' });
}

export function loadOrCreateKeypair(file) {
  if (fs.existsSync(file)) return { keypair: loadKeypair(file), created: false };
  const keypair = generateKeypair();
  saveKeypair(file, keypair);
  return { keypair, created: true };
}

/** The private key as Phantom wants it ("Import private key"). */
export function secretToBase58(kp) {
  return b58.encode(kp.secretKey);
}

function readCompactU16(buf, offset) {
  let value = 0;
  let size = 0;
  for (;;) {
    if (offset + size >= buf.length) throw new Error('Transaction is cut off');
    const byte = buf[offset + size];
    value |= (byte & 0x7f) << (7 * size);
    size++;
    if ((byte & 0x80) === 0) break;
    if (size >= 3) throw new Error('Bad length field in transaction');
  }
  return { value, size };
}

/**
 * Adds our signature to a serialized legacy or v0 transaction (as returned by Jupiter, base64).
 * Refuses to sign anything that doesn't list our wallet as a required signer.
 * Other signature slots (e.g. a Jupiter market maker) are left as they are.
 */
export function signTransaction(txBase64, kp) {
  const tx = Buffer.from(txBase64, 'base64');
  if (tx.length === 0) throw new Error('Empty transaction');
  if (tx[0] === 0x81) {
    throw new Error('Got a v1 transaction; this bot only signs legacy/v0 transactions');
  }
  const { value: numSignatures, size } = readCompactU16(tx, 0);
  const sigStart = size;
  const msgStart = sigStart + numSignatures * 64;
  if (numSignatures === 0 || msgStart >= tx.length) throw new Error('Malformed transaction');
  const message = tx.subarray(msgStart);

  let p = 0;
  if (message[0] & 0x80) {
    const version = message[0] & 0x7f;
    if (version !== 0) throw new Error(`Unsupported transaction message version ${version}`);
    p = 1;
  }
  const numRequiredSignatures = message[p];
  p += 3; // header: required sigs, readonly signed, readonly unsigned
  if (numRequiredSignatures !== numSignatures) throw new Error('Transaction signature count mismatch');
  const { value: numKeys, size: keysLenSize } = readCompactU16(message, p);
  p += keysLenSize;

  let index = -1;
  const ours = Buffer.from(kp.publicKey);
  for (let i = 0; i < Math.min(numRequiredSignatures, numKeys); i++) {
    if (ours.equals(message.subarray(p + i * 32, p + (i + 1) * 32))) {
      index = i;
      break;
    }
  }
  if (index < 0) throw new Error('Refusing to sign: this transaction is not for the bot wallet');

  const signature = crypto.sign(null, message, kp.privateKey);
  signature.copy(tx, sigStart + index * 64);
  return {
    signed: tx.toString('base64'),
    signerIndex: index,
    // The transaction id is always the first signature.
    txid: index === 0 ? b58.encode(signature) : null,
  };
}
