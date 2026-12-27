// Check the two recovery schedules against an uninterrupted fork control.
// No RPC access, wallet or machine state is needed to replay the reports.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';
import { verifyResumeSpend } from './verify-spend.mjs';
import { verifyArchive as previous } from './verify-return.mjs';

export function verifyResume(run, vm, mode) {
  assert.ok(mode === 'pending' || mode === 'confirmed');
  return verifyResumeSpend(run, vm, mode);
}

export function verifyResumeTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    const report = scenario => read(scenario + '-' + topology + suffix);
    ids.push(...verifyResumeSpend(report('fork-a'), vm));
    for (const mode of ['pending', 'confirmed']) {
      ids.push(...verifyResume(report(mode), vm, mode));
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent restart and control runs');
  return ids;
}

export function verifyArchive() {
  const base = new URL('../evidence/v0.11-dev.25/', import.meta.url);
  const current = verifyResumeTrials(name => JSON.parse(readFileSync(new URL(name + '.json', base))));
  const all = [...previous(), ...current];
  assert.equal(new Set(all).size, all.length, 'Expected fresh trials after dev.24');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified cold restart, isolated wallet recovery and both rejoin schedules.');
}
