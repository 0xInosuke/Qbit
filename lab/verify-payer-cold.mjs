// Compare a fresh payer returning at 103 with a daemon-only restart at
// that height and a fresh payer returning after settlement at 104.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous } from './verify-payer-reboot.mjs';
import { verifyColdReorg } from './verify-payer-reorg.mjs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';

const directory = new URL('../evidence/v0.11-dev.20/', import.meta.url);

export function verifyRestartMatrix(read, suffix, verifyReorg) {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['pending', 'reboot', 'cold']) {
      const report = read(scenario + '-' + mode + suffix);
      ids.push(...verifyReorg(report, mode === 'vm', scenario));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent cold return and control trials');
  return ids;
}

export function verifyColdTrials(read, suffix = '') {
  return verifyRestartMatrix(read, suffix, verifyColdReorg);
}

export function verifyArchive() {
  const current = verifyColdTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.19');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified pending payments across payer reboots, both restart controls and disconnected wallet checks.');
}
