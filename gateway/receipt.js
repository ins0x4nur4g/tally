'use strict';
// Canonical receipt encoding. The contract builds the same 80 bytes in
// contracts/meter/src/lib.rs (receipt_message) and exposes them through the
// receipt_hash view, so a client can always check itself against the chain.
const nacl = require('tweetnacl');

const PREFIX = Buffer.from('tally-receipt-v1', 'ascii'); // 16 bytes
const LEN = 80;

function i128be(value) {
  let x = BigInt(value);
  if (x < 0n) x += 1n << 128n;
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(x >> 64n, 0);
  b.writeBigUInt64BE(x & 0xffffffffffffffffn, 8);
  return b;
}

function receiptMessage({ nonce, id, cumulative, seq }) {
  const nonceBuf = Buffer.from(nonce);
  if (nonceBuf.length !== 32) throw new Error('nonce must be 32 bytes');
  const msg = Buffer.alloc(LEN);
  PREFIX.copy(msg, 0);
  nonceBuf.copy(msg, 16);
  msg.writeBigUInt64BE(BigInt(id), 48);
  i128be(cumulative).copy(msg, 56);
  msg.writeBigUInt64BE(BigInt(seq), 72);
  return msg;
}

function signReceipt({ seed, nonce, id, cumulative, seq }) {
  const kp = nacl.sign.keyPair.fromSeed(Buffer.from(seed));
  const msg = receiptMessage({ nonce, id, cumulative, seq });
  return Buffer.from(nacl.sign.detached(msg, kp.secretKey));
}

function verifyReceipt({ publicKey, nonce, id, cumulative, seq, signature }) {
  const msg = receiptMessage({ nonce, id, cumulative, seq });
  return nacl.sign.detached.verify(msg, Buffer.from(signature), Buffer.from(publicKey));
}

function publicKeyFromSeed(seed) {
  return Buffer.from(nacl.sign.keyPair.fromSeed(Buffer.from(seed)).publicKey);
}

module.exports = { PREFIX, LEN, receiptMessage, signReceipt, verifyReceipt, publicKeyFromSeed, i128be };
