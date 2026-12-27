// A worker starting after B mines must establish the new confirmation
// without borrowing the pending observations made by its predecessor.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedReconfirmIds, projectReconfirmation, recoveryArchiveIds } from './verify-return-reconfirm.mjs';
import { archivedCheckIds, verifyCheck, verifyCheckPrefixes } from './verify-return-renew-check.mjs';
import { archivedGuestVersion } from './verify-spend.mjs';

const beforeRecovery = {
  mode: 'recover-late', minedAt: 117, startedAfter: [120, 124], reads: [121, 122, 123, 124],
};

export function projectLate(trial, control, schedule = beforeRecovery) {
  const controller = trial?.controller;
  assert.ok(controller?.reconfirmation);
  const sources = { ...controller.source_sha256 };
  for (const path of ['lab/late_trial.py', 'lab/payment_late.py']) {
    checkSource(sources, path);
    delete sources[path];
  }

  // In the control the prior audit ends at 116. Otherwise all three
  // nodes see block 113 before the first worker starts. Its final read
  // precedes the retry, which must query both peers again.
  const { startedAfter, ...reconfirmation } = controller.reconfirmation;
  assert.deepEqual(startedAfter, control ? [116] : schedule.startedAfter);
  return projectReconfirmation({
    ...trial, controller: { ...controller, source_sha256: sources, reconfirmation },
  }, control, schedule);
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent late recovery observations');
  return ids;
}

export function verifyLate(trial, vm, fork, control = false) {
  const { run, ids } = projectLate(trial, control);
  return independent([...verifyCheck(run, vm, fork), ...ids]);
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.35/${name}.json`, import.meta.url)));
  assert.equal(archivedGuestVersion(trial.source_sha256), 34, 'Expected the original dev.35 spending scripts');
  return trial;
}

export function archivedLateIds() {
  return recoveryArchiveIds(readArchive, verifyLate);
}

export function verifyLatePrefixes(read, suffix) {
  const ids = verifyCheckPrefixes(read, suffix);
  independent([...ids, ...archivedCheckIds(), ...archivedReconfirmIds()]);
  return ids;
}

function verifyTrials(read, suffix, control) {
  return verifyLatePrefixes(name => {
    const trial = read(control ? name.replace('fork-', 'control-') : name);
    return projectLate(trial, control);
  }, suffix);
}

export function verifyLateTrials(read, suffix = '') {
  return verifyTrials(read, suffix, false);
}

export function verifyControls(read = readArchive) {
  return verifyTrials(read, '-proc', true);
}

export function verifyArchive(read = readArchive) {
  const ids = verifyLateTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified mining before recovery, one replacement at 113, safe reuse and both pending controls.');
}
