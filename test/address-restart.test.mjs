import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAttribution } from '../core/check-address-restart.mjs';

// Two possible wallet roles for the same witness-v2 fixture. No daemon or keys.
const address = 'qbcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0ssn39dp';
const bitcoin = 'bcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0s6cwaju';
const program = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const hex = '5220' + program;
const output = { scriptPubKey: { address, hex } };
const other = { address, scriptPubKey: hex, witness_version: 2, witness_program: program,
  ismine: false, ischange: false, labels: [] };

for (const change of [false, true]) {
  test(`locked wallet ${change ? 'change' : 'receipt'} must retain its owner, role and v2 program`, () => {
    const owner = { ...other, ismine: true, ischange: change, labels: change ? [] : ['receiver'] };
    checkAttribution(output, owner, other, change);
    for (const altered of [{ ismine: false }, { ischange: !change }, { labels: ['wrong'] },
      { address: bitcoin }, { scriptPubKey: hex.slice(0, -2) + 'ff' }, { witness_version: 1 },
      { witness_program: '00'.repeat(32) }]) {
      assert.throws(() => checkAttribution(output, { ...owner, ...altered }, other, change));
    }
    assert.throws(() => checkAttribution(output, owner, { ...other, ismine: true }, change));
    for (const invalid of [bitcoin, 'q' + bitcoin]) {
      const foreign = { scriptPubKey: { address: invalid, hex } };
      assert.throws(() => checkAttribution(foreign, { ...owner, address: invalid },
        { ...other, address: invalid }, change), /network|checksum/);
    }
  });
}
