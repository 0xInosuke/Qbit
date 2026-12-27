import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { MAX_MONEY } from '../core/bitcoin-rules.mjs';

function fixture() {
  const {privateKey,publicKey} = generateKeyPairSync('ml-dsa-65');
  const scriptPubKey = keyPathScript(publicKey);
  return {
    inputs:[{txid:'ab'.repeat(32),vout:0,amountSats:20000n,scriptPubKey,privateKey}],
    outputs:[{amountSats:10000n,scriptPubKey}],feeSats:10000n,
  };
}

test('Offline key-path signing checks the previous output against the private key', () => {
  const data = fixture();
  assert.deepEqual(data.inputs[0].scriptPubKey,keyPathScript(data.inputs[0].privateKey));
  assert.match(signPayment(data),/^02000000000101/);
  data.inputs[0].scriptPubKey = fixture().inputs[0].scriptPubKey;
  assert.throws(() => signPayment(data), /does not match/);
  assert.throws(() => keyPathScript(generateKeyPairSync('ed25519').publicKey), /ML-DSA-65/);
});

test('Offline signing rejects duplicate outpoints, invalid amounts and unintended fees', () => {
  const data = fixture();
  const item = data.inputs[0];
  const duplicate = {...item,txid:item.txid.toUpperCase()};
  assert.throws(() => signPayment({...data,inputs:[item,duplicate]}), /Duplicate/);
  for (const feeSats of [10000,-1n,MAX_MONEY+1n]) {
    assert.throws(() => signPayment({...data,feeSats}), /amount/);
  }
  assert.throws(() => signPayment({...data,feeSats:9999n}), /balance/);
  assert.throws(() => signPayment({...data,inputs:[{...item,amountSats:-1n}]}), /amount/);
  assert.throws(() => signPayment({...data,outputs:[]}), /nonempty/);
});

test('Offline signing rejects malformed identifiers, timings and non-Qbit outputs', () => {
  const data = fixture();
  for (const args of [{txid:'00'},{vout:0xffffffff},{sequence:0x100000000}]) {
    assert.throws(() => signPayment({...data,inputs:[{...data.inputs[0],...args}]}));
  }
  assert.throws(() => signPayment({...data,lockTime:-1}), /uint32/);
  data.outputs[0].scriptPubKey = Buffer.alloc(34);
  assert.throws(() => signPayment(data), /destination/);
});
