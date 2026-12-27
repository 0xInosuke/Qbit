// The exit control ends on B and C. Only a new payer runtime can supply
// the disconnected confirmation and later observe the winning chain.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous } from './verify-payer-exit.mjs';
import { verifyRebootReorg } from './verify-payer-reorg.mjs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';

const directory = new URL('../evidence/v0.11-dev.19/', import.meta.url);

export function verifyRebootTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['late', 'exit', 'reboot']) {
      const report = read(scenario + '-' + mode + suffix);
      ids.push(...verifyRebootReorg(report, mode === 'vm', scenario));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent reboot and control trials');
  return ids;
}

export function verifyArchive() {
  const current = verifyRebootTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.18');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified same-disk payer reboots, controlled exits, late returns and disconnected wallet controls.');
}
