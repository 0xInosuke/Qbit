import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { addressOf, createWallet, signBytes, validAddress, verifyBytes } from '../wallet.mjs';

const wallet = createWallet();
const bytes = Buffer.from('qdev1/test: payment');
const signature = signBytes(wallet.privateKey, bytes);

test('address commits to DER bytes and checksums the full ASCII body', () => {
  const { publicKey, address } = wallet;
  const der = Buffer.from(publicKey, 'base64');
  assert.equal(der.length, 1974);
  const body = 'qdev1' + createHash('sha256').update(der).digest('hex');
  const checksum = createHash('sha256').update(body, 'ascii').digest('hex').slice(0, 8);
  assert.equal(address, body + checksum);
  assert.equal(addressOf(publicKey), address);
  assert.equal(validAddress(address), true);
  const typo = address.slice(0, -1) + (address.endsWith('0') ? '1' : '0');
  for (const input of [typo, address.toUpperCase(), address + '\n', body, null, 0]) {
    assert.equal(validAddress(input), false);
  }
});

test('signatures verify with both the wallet and the native ML-DSA-65 API', () => {
  const key = createPublicKey({
    key: Buffer.from(wallet.publicKey, 'base64'), type: 'spki', format: 'der',
  });
  assert.equal(key.asymmetricKeyType, 'ml-dsa-65');
  const raw = Buffer.from(signature, 'base64');
  assert.equal(raw.length, 3309);
  assert.equal(verify(null, bytes, key, raw), true);
  assert.equal(verifyBytes(wallet.publicKey, bytes, signature), true);
  assert.equal(verifyBytes(createWallet().publicKey, bytes, signature), false);
  assert.equal(verifyBytes(wallet.publicKey, Buffer.from('other'), signature), false);
  raw[0] ^= 1;
  assert.equal(verifyBytes(wallet.publicKey, bytes, raw.toString('base64')), false);
});

test('reject malformed inputs and alternate encodings', () => {
  const malformed = Buffer.alloc(1974).toString('base64');
  for (const input of [null, '', malformed, wallet.publicKey + '\n', wallet.publicKey + '=']) {
    assert.throws(() => addressOf(input));
    assert.equal(verifyBytes(input, bytes, signature), false);
  }
  for (const input of [null, '', signature.slice(1), signature + ' ', signature + '=']) {
    assert.equal(verifyBytes(wallet.publicKey, bytes, input), false);
  }
  assert.equal(verifyBytes(wallet.publicKey, bytes.toString(), signature), false);
  assert.throws(() => signBytes(wallet.privateKey, bytes.toString()), TypeError);
  assert.throws(() => signBytes(generateKeyPairSync('ed25519').privateKey, bytes), TypeError);
});
