// Replay the second interruption before the sender can reconnect. Both
// mining schedules use the same single-interruption control per topology.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyInterop } from './verify-mldsa.mjs';
import { verifyArchive as previous, verifyResume } from './verify-return-resume.mjs';
import { verifyCurrentSpend, verifyTwiceSpend } from './verify-spend.mjs';

const readReport = path => JSON.parse(readFileSync(new URL('../evidence/' + path + '.json', import.meta.url)));

function previousIds() {
  const vm = readReport('v0.12-dev.1/confirmed-vm');
  const interop = readReport('v0.12-dev.1/interop');
  verifyInterop(interop);
  const { credit, spend, tip, utxoHash } = interop.network;
  return [
    ...previous(), ...verifyResume(vm, true, 'confirmed'),
    credit.txid, spend.txid, tip, utxoHash,
  ];
}

export function verifyTwice(run, vm, mode) {
  return verifyTwiceSpend(run, vm, mode, true);
}

function checkTrials(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    const report = scenario => read(scenario + '-' + topology + suffix);
    ids.push(...verify(report('single'), vm, 'pending', false));
    for (const mode of ['pending', 'confirmed']) {
      ids.push(...verify(report(mode), vm, mode, true));
    }
  }
  const all = [...previousIds(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected independent return trials and controls');
  return ids;
}

export function verifyTwiceTrials(read, suffix = '') {
  return checkTrials(read, suffix, verifyTwiceSpend);
}

export function verifyCurrentTwiceTrials(read, suffix = '') {
  return checkTrials(read, suffix, (run, vm, mode, twice) => verifyCurrentSpend(run, vm, 'A', mode, twice));
}

export function verifyArchive() {
  return verifyTwiceTrials(name => readReport('v0.12-dev.2/' + name));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two isolated recoveries, a single wallet debit and both reconfirmation schedules.');
}
