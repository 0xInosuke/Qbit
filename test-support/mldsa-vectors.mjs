// Only public verification cases. The raw source pins live in lab/import-mldsa-vectors.mjs.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { keyPathScript } from '../core/keypath.mjs';

const files = {
  acvp: '3a40ed77d4d9e29d7db2ea1635898727865fd168112cf19d66be9feec51c63e3',
  standards: '9d581ccfa52cc6affff48cba9328df3c1ec32aa02aa1c382a28c754c310922fd',
  'wycheproof-1': 'c4c021e80b23af2021227e5e3ed4be1aaf9cae382131f07833bcc4844ab1076d',
  'wycheproof-2': '88c700a8f01f1ea12c56d53d333b628d4402e56a7dbe58468f82bea2e844d0f0',
  'wycheproof-3': 'f3c8f72a31f2a34477ae9a1fed6f47936fb8e5731dc9b352f046ab9e5a366e94',
};

const spkiHeader = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');
const sha256 = data => createHash('sha256').update(data).digest();

function decode(value) {
  const bytes = Buffer.from(value, 'base64');
  assert.equal(bytes.toString('base64'), value, 'Non-canonical fixture encoding');
  return bytes;
}

export function readCases() {
  const rows = Object.entries(files).flatMap(([name, hash]) => {
    const data = readFileSync(new URL('./ml-dsa-65/' + name + '.json', import.meta.url));
    assert.equal(sha256(data).toString('hex'), hash, name);
    return JSON.parse(data).map(({ id, publicKey, message, context, signature, valid }) => ({
      id, raw: decode(publicKey), message: decode(message), context: decode(context),
      signature: decode(signature), valid,
    }));
  });
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  return rows;
}

// Shape errors are counted separately from a mathematical signature rejection.
// Unexpected provider errors are test failures, even on a negative case.
export function verdict({ raw, message, context, signature }) {
  if (raw.length !== 1952 || signature.length !== 3309 || context.length > 255) return 'format';
  const key = createPublicKey({ key: Buffer.concat([spkiHeader, raw]), format: 'der', type: 'spki' });
  const script = keyPathScript(key);
  assert.deepEqual(script, Buffer.concat([Buffer.from([0x52, 32]), sha256(raw)]));
  return verify(null, message, { key, context }, signature) ? 'accepted' : 'rejected';
}

export function checkCases(rows) {
  const counts = { accepted: 0, rejected: 0, format: 0 };
  for (const row of rows) {
    const result = verdict(row);
    assert.equal(result === 'accepted', row.valid, row.id);
    counts[result]++;
  }
  return counts;
}

export function javaCases(rows) {
  // The JDK 25 provider is exercised only with the fixed-size, empty-context profile.
  return rows.filter(r => r.raw.length === 1952 && r.signature.length === 3309 && !r.context.length);
}

export function javaRow({ id, raw, message, signature, valid }) {
  return [id, Buffer.concat([spkiHeader, raw]).toString('hex'), message.toString('hex'),
    signature.toString('hex'), valid ? '1' : '0'].join('\t');
}
