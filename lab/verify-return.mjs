// Verify both sides of a private return-payment reorganization. Each fork
// has its own wallets, block hashes, signatures and (when present) VM boots.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';
import { verifyArchive as previous, verifyForkSpend } from './verify-spend.mjs';

export function verifyReturn(run, vm, fork) {
  assert.ok(fork === 'A' || fork === 'C', 'Expected isolated wallet A or C');
  return verifyForkSpend(run, vm, fork);
}

export function verifyReturnTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const report = scenario => read(scenario + '-' + mode + suffix);
    ids.push(...verifyForkSpend(report('spend'), vm, null, true));
    for (const fork of ['A', 'C']) {
      ids.push(...verifyForkSpend(report('fork-' + fork.toLowerCase()), vm, fork, true));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent trials for both isolated wallets');
  return ids;
}

export function verifyArchive() {
  const root = new URL('../evidence/v0.11-dev.24/', import.meta.url);
  const current = verifyReturnTrials(name => JSON.parse(readFileSync(new URL(name + '.json', root))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.23');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified both return-payment forks, wallet balances, miner index and controls.');
}
