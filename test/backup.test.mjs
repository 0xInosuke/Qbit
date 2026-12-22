import test from 'node:test';
import assert from 'node:assert/strict';
import { KeyObject } from 'node:crypto';
import { createBackup, restoreBackup } from '../backup.mjs';
import { Chain, UNIT } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';

const wallet = createWallet();
const recipient = createWallet();
const passphrase = 'test-only-12';
const backup = createBackup(wallet, passphrase);
const failure = { message: 'Could not restore the wallet. Check the passphrase and backup file.' };

test('encrypted JSON round-trip restores a signing wallet that spends prior rewards', () => {
  const chain = new Chain();
  chain.mine(wallet.address);
  const encoded = JSON.stringify(backup);
  const clear = wallet.privateKey.export({ format: 'der', type: 'pkcs8' });
  assert.equal(encoded.includes(clear.toString('base64')), false);
  assert.equal(encoded.includes(clear.toString('hex')), false);
  assert.equal(encoded.includes(passphrase), false);
  assert.doesNotMatch(encoded, /"privateKey"|PRIVATE KEY/);
  clear.fill(0);
  const restored = restoreBackup(JSON.parse(encoded), passphrase);
  assert.ok(restored.privateKey instanceof KeyObject);
  assert.equal(restored.privateKey.asymmetricKeyType, 'ml-dsa-65');
  assert.equal(restored.address, wallet.address);
  assert.equal(restored.publicKey, wallet.publicKey);
  const tx = chain.payment(restored, recipient.address, UNIT);
  chain.mine(wallet.address, [tx]);
  assert.equal(chain.balance(recipient.address), UNIT);
  assert.equal(chain.balance(restored.address), 99 * UNIT);
  assert.equal(chain.verify(), true);
});

test('fresh salt and nonce produce distinct backups for the same wallet and password', () => {
  const other = createBackup(wallet, passphrase);
  assert.equal(other.address, backup.address);
  for (const field of ['salt', 'nonce', 'ciphertext', 'tag']) {
    assert.notEqual(other[field], backup[field]);
  }
});

test('incorrect password, changed address, ciphertext or tag all report the same error', () => {
  assert.throws(() => restoreBackup(backup, passphrase + 'x'), failure);
  assert.throws(() => restoreBackup({ ...backup, address: recipient.address }, passphrase), failure);
  for (const field of ['ciphertext', 'tag']) {
    const bytes = Buffer.from(backup[field], 'base64');
    bytes[0] ^= 1;
    const changed = { ...backup, [field]: bytes.toString('base64') };
    assert.throws(() => restoreBackup(changed, passphrase), failure);
  }
});

test('reject unknown formats, extra fields, invalid lengths and non-canonical base64', () => {
  const { nonce, ...incomplete } = backup;
  for (const value of [null, [], incomplete, { ...backup, version: 2 },
    { ...backup, kdf: { N: 1 } }, { ...backup, extra: true }, { ...backup, nonce: nonce + '=' },
    { ...backup, salt: 1 }, { ...backup, tag: '' }, { ...backup, ciphertext: 'a'.repeat(12000) }]) {
    assert.throws(() => restoreBackup(value, passphrase), failure);
  }
  assert.throws(() => createBackup({ ...wallet, address: recipient.address }, passphrase),
    { message: 'Wallet backup failed' });
});

test('password length counts Unicode code points, with both bounds inclusive', () => {
  for (const invalid of [null, 12, 'a'.repeat(11), '🌙'.repeat(11), 'b'.repeat(257)]) {
    assert.throws(() => createBackup(wallet, invalid), /12 to 256/);
    assert.throws(() => restoreBackup(backup, invalid), /12 to 256/);
  }
  const long = '🌙'.repeat(256);
  assert.equal(restoreBackup(createBackup(wallet, long), long).address, wallet.address);
});
