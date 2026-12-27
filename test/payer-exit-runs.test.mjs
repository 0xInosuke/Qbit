import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyExitTrials } from '../lab/verify-payer-exit.mjs';

const directory = new URL('../evidence/v0.11-dev.18/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

test('each payment scenario is exercised on both topologies and compared with the previous release', () => {
  const seen = new Set();
  const ids = verifyExitTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name);
  });
  assert.deepEqual(ids, verifyArchive());
  assert.equal(seen.size, 28);
  for (const name of ['exit', 'pending', 'late', 'payer', 'repeat', 'delayed']) {
    for (const topology of ['proc', 'vm']) assert.ok(seen.has(name + '-' + topology));
  }
});

test('the controlled exit and the successful return use different guests', () => {
  const reused = read('pending-vm').events.find(row => row.id === 'A').boot;
  assert.throws(() => verifyExitTrials(name => {
    const run = read(name);
    if (name === 'exit-vm') {
      for (const row of run.events) if (row.id === 'A') row.boot = reused;
    }
    return run;
  }), /independent exit and recovery trials/);
});

test('a missing recovery cannot be replaced by another successful trial or an exit', () => {
  for (const [target, other] of [
    ['exit-proc', 'pending-proc'], ['pending-vm', 'exit-vm'],
    ['late-vm', 'late-proc'], ['late-proc', 'pending-proc'],
  ]) {
    assert.throws(() => verifyExitTrials(name => read(name === target ? other : name)));
  }
});
