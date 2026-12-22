import {
  KeyObject, createCipheriv, createDecipheriv, createPrivateKey, createPublicKey,
  randomBytes, scryptSync,
} from 'node:crypto';
import { addressOf, validAddress } from './wallet.mjs';

const FORMAT = {
  format: 'qbit-wallet', version: 1, algorithm: 'ml-dsa-65',
  kdf: 'scrypt-N131072-r8-p1', cipher: 'aes-256-gcm',
};
const FIELDS = [...Object.keys(FORMAT), 'address', 'salt', 'nonce', 'ciphertext', 'tag'];
const PKCS8 = { format: 'der', type: 'pkcs8' };
const MAX_DER_BYTES = 8192;

function checkPassphrase(text) {
  if (typeof text === 'string' && text.length <= 512 && text.isWellFormed()) {
    const length = Array.from(text).length;
    if (length >= 12 && length <= 256) return;
  }
  throw new Error('The backup passphrase must contain 12 to 256 characters');
}

// Version 1 fixes the work factor locally. Files never supply KDF parameters.
function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 });
}

function metadata(address, salt, nonce) {
  return Buffer.from(JSON.stringify([...Object.values(FORMAT), address, salt, nonce]));
}

function decode(text, size) {
  const limit = size ?? MAX_DER_BYTES;
  if (typeof text !== 'string' || !text.length || text.length > 4 * Math.ceil(limit / 3)) {
    throw new Error();
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > limit || (size && bytes.length !== size) ||
      bytes.toString('base64') !== text) throw new Error();
  return bytes;
}

function deriveWallet(privateKey) {
  if (!(privateKey instanceof KeyObject) || privateKey.type !== 'private' ||
      privateKey.asymmetricKeyType !== FORMAT.algorithm) throw new Error();
  const publicKey = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' }).toString('base64');
  return { privateKey, publicKey, address: addressOf(publicKey) };
}

export function createBackup(wallet, passphrase) {
  checkPassphrase(passphrase);
  let key, secret;
  try {
    const { privateKey, publicKey, address } = deriveWallet(wallet.privateKey);
    if (publicKey !== wallet.publicKey || address !== wallet.address) throw new Error();
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const header = {
      ...FORMAT, address, salt: salt.toString('base64'), nonce: nonce.toString('base64'),
    };
    key = deriveKey(passphrase, salt);
    const cipher = createCipheriv(FORMAT.cipher, key, nonce, { authTagLength: 16 });
    cipher.setAAD(metadata(address, header.salt, header.nonce));
    secret = privateKey.export(PKCS8);
    if (secret.length > MAX_DER_BYTES) throw new Error();
    const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
    return {
      ...header, ciphertext: encrypted.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
    };
  } catch {
    throw new Error('Wallet backup failed');
  } finally {
    secret?.fill(0);
    key?.fill(0);
  }
}

export function restoreBackup(backup, passphrase) {
  checkPassphrase(passphrase);
  let key, secret;
  try {
    if (Object.getPrototypeOf(backup) !== Object.prototype ||
        Object.keys(backup).length !== FIELDS.length ||
        !FIELDS.every(name => Object.hasOwn(backup, name)) ||
        !Object.entries(FORMAT).every(([name, value]) => backup[name] === value) ||
        !validAddress(backup.address)) throw new Error();
    const salt = decode(backup.salt, 16);
    const nonce = decode(backup.nonce, 12);
    const tag = decode(backup.tag, 16);
    const encrypted = decode(backup.ciphertext);
    key = deriveKey(passphrase, salt);
    const cipher = createDecipheriv(FORMAT.cipher, key, nonce, { authTagLength: 16 });
    cipher.setAAD(metadata(backup.address, backup.salt, backup.nonce));
    cipher.setAuthTag(tag);
    // GCM releases plaintext before final authentication. Import only after final().
    secret = cipher.update(encrypted);
    if (cipher.final().length !== 0) throw new Error();
    const wallet = deriveWallet(createPrivateKey({ ...PKCS8, key: secret }));
    if (wallet.address !== backup.address) throw new Error();
    return wallet;
  } catch {
    throw new Error('Could not restore the wallet. Check the passphrase and backup file.');
  } finally {
    secret?.fill(0);
    key?.fill(0);
  }
}
