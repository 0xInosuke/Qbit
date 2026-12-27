import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyRecoveryTrials } from '../lab/verify-reorg-recovery.mjs';

const directory = new URL('../evidence/v0.11-dev.17/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

test('all four reorganization timings replay with fresh identities and the expected topology', () => {
  const paths = new Set();
  const ids = verifyRecoveryTrials(name => {
    assert.ok(!paths.has(name));
    paths.add(name);
    return read(name);
  });
  assert.deepEqual(ids, verifyArchive());
  assert.equal(paths.size, 24);
  for (const timing of ['late', 'pending', 'repeat', 'delayed']) {
    assert.ok(paths.has(timing + '-proc'));
    assert.equal(paths.has(timing + '-vm'), ['repeat', 'delayed'].includes(timing));
  }
});

test('single-stop controls reject an extra restart or a different settlement time', () => {
  for (const [name, other] of [
    ['late-proc', 'pending-proc'], ['pending-proc', 'repeat-proc'],
    ['repeat-vm', 'delayed-vm'], ['delayed-vm', 'delayed-proc'],
  ]) {
    assert.throws(() => verifyRecoveryTrials(path => read(path === name ? other : path)));
  }
});

test('one guest boot cannot count as two separate network exercises', () => {
  const other = read('repeat-vm').events[0].boot;
  assert.throws(() => verifyRecoveryTrials(name => {
    const report = read(name);
    if (name === 'delayed-vm') {
      const first = report.events[0].boot;
      for (const row of report.events) if (row.boot === first) row.boot = other;
    }
    return report;
  }), /independent payer and fork histories/);
});
