'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { receiptMessage, signReceipt, verifyReceipt, publicKeyFromSeed, i128be, LEN } = require('./receipt');

const nonce = Buffer.from('5ec0ffee'.repeat(8), 'hex');
const seed = Buffer.from('11'.repeat(32), 'hex');

test('message is 80 bytes with the documented layout', () => {
  const msg = receiptMessage({ nonce, id: 2, cumulative: 250000n, seq: 7 });
  assert.equal(msg.length, LEN);
  assert.equal(msg.subarray(0, 16).toString('ascii'), 'tally-receipt-v1');
  assert.deepEqual(msg.subarray(16, 48), nonce);
  assert.equal(msg.readBigUInt64BE(48), 2n);
  assert.equal(msg.readBigUInt64BE(56), 0n);
  assert.equal(msg.readBigUInt64BE(64), 250000n);
  assert.equal(msg.readBigUInt64BE(72), 7n);
});

test('i128 encoding is two-complement big endian', () => {
  assert.equal(i128be(1n).toString('hex'), '00'.repeat(15) + '01');
  assert.equal(i128be(-1n).toString('hex'), 'ff'.repeat(16));
  assert.equal(i128be(2n ** 127n - 1n).toString('hex'), '7f' + 'ff'.repeat(15));
});

test('sign and verify round trip, and each field is bound', () => {
  const sig = signReceipt({ seed, nonce, id: 2, cumulative: 250000n, seq: 7 });
  const publicKey = publicKeyFromSeed(seed);
  assert.equal(verifyReceipt({ publicKey, nonce, id: 2, cumulative: 250000n, seq: 7, signature: sig }), true);
  assert.equal(verifyReceipt({ publicKey, nonce, id: 3, cumulative: 250000n, seq: 7, signature: sig }), false);
  assert.equal(verifyReceipt({ publicKey, nonce, id: 2, cumulative: 250001n, seq: 7, signature: sig }), false);
  assert.equal(verifyReceipt({ publicKey, nonce, id: 2, cumulative: 250000n, seq: 8, signature: sig }), false);
  assert.equal(verifyReceipt({ publicKey, nonce, id: 2, cumulative: 250000n, seq: 7, signature: Buffer.alloc(64) }), false);
});
