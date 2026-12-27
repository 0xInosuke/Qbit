// Single-use regtest fixture. No transaction selection, storage or network access.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { keyPathScript } from '../core/keypath.mjs';

const hex = text => Buffer.from(text, 'hex');
const cat = (...parts) => Buffer.concat(parts);
const sha = bytes => createHash('sha256').update(bytes).digest();
const tag = sha('TapSighash');
export const domain = Buffer.from('Qbit/ML-DSA-65/v1\0', 'ascii');

function sats(n) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(n));
  return bytes;
}

export function publicIdentity(der) {
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  assert.deepEqual(key.export({ format: 'der', type: 'spki' }), der);
  const script = keyPathScript(key);
  const raw = der.subarray(-1952);
  assert.deepEqual(script, cat(hex('5220'), sha(raw)));
  return { key, raw, script };
}

// Fixed BIP341 DEFAULT key-path payment with one input, one output and no annex.
export function preparePayment({ txid, vout, amountSats, destination }, { key, raw, script }) {
  assert.match(txid, /^[0-9a-f]{64}$/);
  assert.ok(vout === 0 || vout === 1);
  assert.equal(amountSats, 700_000_000);
  assert.ok(Buffer.isBuffer(destination));
  assert.match(destination.toString('hex'), /^5220[0-9a-f]{64}$/);
  assert.notDeepEqual(destination, script);
  const version = hex('02000000');
  const lockTime = hex('00000000');
  const outpoint = cat(hex(txid).reverse(), Buffer.of(vout, 0, 0, 0));
  const sequence = hex('fdffffff');
  const output = cat(sats(amountSats - 10_000), Buffer.of(34), destination);
  const body = cat(Buffer.of(1), outpoint, Buffer.of(0), sequence, Buffer.of(1), output);
  const spendId = sha(sha(cat(version, body, lockTime))).reverse().toString('hex');
  const digest = sha(cat(tag, tag, Buffer.of(0, 0), version, lockTime,
    sha(outpoint), sha(sats(amountSats)), sha(cat(Buffer.of(34), script)), sha(sequence),
    sha(output), Buffer.alloc(5))); // spend type zero, input index zero

  function assemble(signature) {
    assert.equal(signature.length, 3309);
    assert.ok(verify(null, cat(domain, digest), key, signature), 'Java signature did not verify');
    assert.equal(verify(null, digest, key, signature), false, 'Missing Qbit prefix');
    const witness = cat(hex('02fded0c'), signature, hex('fda007'), raw);
    return cat(version, hex('0001'), body, witness, lockTime).toString('hex');
  }
  return { spendId, digest, assemble };
}
