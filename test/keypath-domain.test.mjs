import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signedPair } from '../test-support/keypath-fixture.mjs';
import { checkCases, javaCases, readCases, verdict } from '../test-support/mldsa-vectors.mjs';

const rows = readCases();

test('both v2 witnesses sign their own Qbit-prefixed digest with an empty FIPS 204 context', () => {
  const [a, b] = signedPair();
  assert.notDeepEqual(a.digest, b.digest);
  assert.equal(verdict({ ...a, context: Buffer.alloc(0), message: b.message }), 'rejected');
});

for (const [source, accepted, rejected, format] of [
  ['acvp', 3, 12, 0],
  ['wycheproof', 79, 119, 12],
  ['standards', 1, 0, 0],
]) {
  test('ML-DSA-65 verification agrees with ' + source, () => {
    const cases = rows.filter(row => row.id.startsWith(source + '-'));
    assert.deepEqual(checkCases(cases), { accepted, rejected, format });
  });
}

test('the standards example needs its own 16-byte context', () => {
  const row = rows.find(r => r.id === 'standards-7');
  assert.equal(row.context.length, 16);
  assert.equal(verdict({ ...row, context: Buffer.alloc(0) }), 'rejected');
});

test('the independent JDK subset covers all 197 fixed-size empty-context cases', () => {
  const subset = javaCases(rows);
  assert.equal(subset.length, 197);
  assert.equal(subset.filter(row => row.valid).length, 77);
  assert.deepEqual(checkCases(subset), { accepted: 77, rejected: 120, format: 0 });
});
