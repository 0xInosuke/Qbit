import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { keyPathScript, signPayment } from '../core/keypath.mjs';

const hex = value => Buffer.from(value, 'hex');
const sha256 = bytes => createHash('sha256').update(bytes).digest();

function signer() {
  const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-1952);
  const scriptPubKey = Buffer.concat([hex('5220'), sha256(raw)]);
  assert.deepEqual(keyPathScript(publicKey), scriptPubKey);
  return { privateKey, publicKey, raw, scriptPubKey };
}

export function signedPair() {
  const witnesses = [];
  const [alice, bob] = [signer(), signer()];
  const destination = '5220' + '42'.repeat(32);
  const wire = hex(signPayment({
    inputs: [
      { ...alice, txid: '01' + 'ab'.repeat(31), vout: 7, amountSats: 10_000n, sequence: 0xfffffffd },
      { ...bob, txid: '23' + 'cd'.repeat(31), vout: 9, amountSats: 20_000n, sequence: 0xfffffffe },
    ],
    outputs: [{ amountSats: 25_000n, scriptPubKey: hex(destination) }],
    feeSats: 5_000n,
    lockTime: 123,
  }));

  // Independent little-endian fixture. Only the two previous scripts depend on the fresh keys.
  const first = 'ab'.repeat(31) + '0107000000';
  const second = 'cd'.repeat(31) + '2309000000';
  const output = 'a86100000000000022' + destination;
  const lockTime = '7b000000';
  const body = hex('02000000000102' + first + '00fdffffff' + second + '00feffffff01' + output);
  assert.deepEqual(wire.subarray(0, body.length), body);

  const tag = sha256('TapSighash');
  const common = Buffer.concat([
    tag, tag, hex('000002000000' + lockTime), // epoch, SIGHASH_DEFAULT, version, lock time
    sha256(hex(first + second)),
    sha256(hex('1027000000000000204e000000000000')),
    sha256(Buffer.concat([hex('22'), alice.scriptPubKey, hex('22'), bob.scriptPubKey])),
    sha256(hex('fdfffffffeffffff')),
    sha256(hex(output)),
    hex('00'), // key path, no annex
  ]);

  const domain = Buffer.from('Qbit/ML-DSA-65/v1\0', 'ascii');
  let offset = body.length;
  function take(size) {
    const start = offset;
    offset += size;
    return wire.subarray(start, offset);
  }
  for (const [owner, index] of [[alice, '00000000'], [bob, '01000000']]) {
    assert.deepEqual(take(4), hex('02fded0c')); // two items, 3,309-byte signature without trailing hash type
    const signature = take(3309);
    assert.deepEqual(take(3), hex('fda007'));
    assert.deepEqual(take(1952), owner.raw);

    const digest = sha256(Buffer.concat([common, hex(index)]));
    const message = Buffer.concat([domain, digest]);
    const key = owner.publicKey;
    witnesses.push({ id: 'node-' + witnesses.length, raw: owner.raw, program: owner.scriptPubKey.subarray(2),
      signature, digest, message, valid: true });
    assert.ok(verify(null, message, { key, context: Buffer.alloc(0) }, signature));
    assert.equal(verify(null, digest, key, signature), false);
    assert.equal(verify(null, digest, { key, context: domain }, signature), false);
    assert.equal(verify(null, message, { key, context: domain }, signature), false);
  }
  assert.deepEqual(wire.subarray(offset), hex(lockTime));
  return witnesses;
}
