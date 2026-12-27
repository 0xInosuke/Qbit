// Check both isolated recoveries against a miner that retained its pool.
// Only the miner's observation before a retry counts as passive delivery.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous } from './verify-return-twice.mjs';
import { verifyCurrentRelay, verifyCurrentSpend, verifyRelayControl, verifyRelaySpend } from './verify-spend.mjs';

export { verifyCurrentRelay, verifyRelaySpend as verifyRelay };

function checkTrials(read, suffix, control, relay) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    const report = scenario => read(scenario + '-' + topology + suffix);
    ids.push(...control(report('control'), vm));
    ids.push(...relay(report('single'), vm, false));
    ids.push(...relay(report('double'), vm, true));
  }
  const all = [...previous(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected independent miner and wallet restart trials');
  return ids;
}

export function verifyRelayTrials(read, suffix = '') {
  return checkTrials(read, suffix, verifyRelayControl, verifyRelaySpend);
}

export function verifyCurrentRelayTrials(read, suffix = '') {
  const control = (run, vm) => verifyCurrentSpend(run, vm, 'A', 'pending', true);
  return checkTrials(read, suffix, control, verifyCurrentRelay);
}

export function verifyArchive() {
  const base = new URL('../evidence/v0.12-dev.3/', import.meta.url);
  return verifyRelayTrials(name => JSON.parse(readFileSync(new URL(name + '.json', base))));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified miner pool loss, passive observations, delivery from C and single settlement.');
}
