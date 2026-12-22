import {
  KeyObject, createHash, createPublicKey, generateKeyPairSync, sign, verify,
} from 'node:crypto';

const ALGORITHM = 'ml-dsa-65';
const SPKI_BYTES = 1974;
const SIGNATURE_BYTES = 3309;
const PREFIX = 'qdev1';
const spki = { format: 'der', type: 'spki' };

// Buffer.from accepts extra whitespace and URL-safe encodings. The wire format
// permits a single, standard base64 representation for each byte string.
function decode(value, size) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(size / 3)) {
    throw new TypeError('Invalid base64 length');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== size || bytes.toString('base64') !== value) {
    throw new TypeError('Invalid base64 encoding');
  }
  return bytes;
}

function readPublicKey(publicKey) {
  const der = decode(publicKey, SPKI_BYTES);
  const key = createPublicKey({ key: der, ...spki });
  if (key.asymmetricKeyType !== ALGORITHM || !key.export(spki).equals(der)) {
    throw new TypeError('Expected a canonical ML-DSA-65 public key');
  }
  return { key, der };
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function encodeAddress(der) {
  const body = PREFIX + sha256Hex(der);
  return body + sha256Hex(body).slice(0, 8);
}

export function createWallet() {
  const { publicKey, privateKey } = generateKeyPairSync(ALGORITHM);
  const der = publicKey.export(spki);
  return { privateKey, publicKey: der.toString('base64'), address: encodeAddress(der) };
}

export function addressOf(publicKey) {
  return encodeAddress(readPublicKey(publicKey).der);
}

export function validAddress(address) {
  if (typeof address !== 'string' || address.length !== PREFIX.length + 72 ||
      !address.startsWith(PREFIX) || !/^[0-9a-f]+$/.test(address.slice(PREFIX.length))) {
    return false;
  }
  return sha256Hex(address.slice(0, -8)).slice(0, 8) === address.slice(-8);
}

// Callers supply the full domain-separated message, including network/version.
export function signBytes(privateKey, bytes) {
  if (!(privateKey instanceof KeyObject) || privateKey.type !== 'private' ||
      privateKey.asymmetricKeyType !== ALGORITHM || !Buffer.isBuffer(bytes)) {
    throw new TypeError('Expected an ML-DSA-65 private key and a message Buffer');
  }
  return sign(null, bytes, privateKey).toString('base64');
}

export function verifyBytes(publicKey, bytes, signature) {
  if (!Buffer.isBuffer(bytes)) return false;
  try {
    const sig = decode(signature, SIGNATURE_BYTES);
    const { key } = readPublicKey(publicKey);
    return verify(null, bytes, key, sig);
  } catch {
    return false;
  }
}
