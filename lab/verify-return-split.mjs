// B reads the old tip and the wallet reads its child in the same pair.
// Check that failed attempt before replaying the two stable readers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as depth from './verify-return-depth.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { verifyMoving } from './verify-return-moving.mjs';
import { recoveryArchiveIds } from './verify-return-reconfirm.mjs';

const mode = 'recover-split';

function checkSplit(events, controller) {
  const { steps, supervisor: { starts }, reconfirmation } = controller;
  const wallet = events[113].id === 'A' ? 0 : 2;
  // The depth verifier reconstructs both three-node snapshots, including
  // their branch, ledger and guest identities. Only B reads twice at 114.
  const miner = events[123];
  assert.deepEqual(events.slice(125, 128), [miner, events[122 + wallet], miner]);
  assert.deepEqual(events[132], events[129 + wallet]);

  const old = controller.renewal.journalSha256;
  const reads = [125, 126, 127, 132];
  assert.deepEqual(starts[10], { mode, journalSha256: old, reads, exit: 79 });
  assert.deepEqual(steps[12], {
    reads, exit: 79, state: 'confirmed', beforeSha256: old, afterSha256: old,
  });
  assert.deepEqual(reconfirmation.split, {
    outcome: 'split', minerHeight: 114, walletHeight: 115, exit: 79,
    sameFile: true, acknowledged: false, journalSha256: old,
  });
  assert.deepEqual(reconfirmation.startedAfter, [124, 132, 140]);
  assert.deepEqual(reconfirmation.audit, [143, 144, 145]);

  // Keep the mining event and snapshots at 128–131. Removing the four
  // attempted reads shifts each subsequent read and audit by four.
  for (const [index, expected] of [[11, [133, 134, 135, 136]], [12, [141, 142]]]) {
    for (const row of [starts[index], steps[index + 2]]) {
      assert.deepEqual(row?.reads, expected);
      row.reads = expected.map(position => position - reads.length);
    }
  }
  starts.splice(10, 1);
  steps.splice(12, 1);
  delete reconfirmation.split;
  reconfirmation.startedAfter = [128, 136];
  reconfirmation.audit = [139, 140, 141];
  return [...events.slice(0, 125), ...events.slice(128, 132), ...events.slice(133)];
}

function project(trial, control) {
  const controller = structuredClone(trial?.controller);
  assert.ok(controller?.reconfirmation && controller.renewal);
  assert.ok(Array.isArray(controller.steps) && Array.isArray(controller.supervisor?.starts));
  assert.ok(Array.isArray(trial.events) && trial.events.length === (control ? 127 : 149));
  assert.ok(trial.events.every(row => row && typeof row === 'object'));
  for (const path of ['lab/payment_moving.py', 'lab/split_trial.py', 'lab/payment_split.py']) {
    checkSource(controller.source_sha256, path);
    delete controller.source_sha256[path];
  }
  const events = control ? trial.events : checkSplit(trial.events, controller);
  for (const start of controller.supervisor.starts.slice(10)) {
    assert.equal(start?.mode, mode);
    start.mode = 'recover-depth';
  }
  return { ...trial, events, controller };
}

export function verifySplit(trial, vm, fork, control = false) {
  return depth.verifyDepth(project(trial, control), vm, fork, control);
}

function readArchive(name, version = 38) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent split read observations');
}

function checkArchive(ids) {
  // Depth checks earlier releases. Also exclude every guest, process
  // and pending control from the two most recent recovery exercises.
  const previous = recoveryArchiveIds(name => readArchive(name, 37), verifyMoving);
  const original = recoveryArchiveIds(name => readArchive(name, 36), depth.verifyDepth);
  independent([...ids, ...previous, ...original]);
  return ids;
}

export function verifySplitTrials(read, suffix = '') {
  return checkArchive(depth.verifyDepthTrials(name => project(read(name), false), suffix));
}

export function verifyControls(read = readArchive) {
  return checkArchive(depth.verifyControls(name => project(read(name), true)));
}

export function verifyArchive(read = readArchive) {
  const ids = verifySplitTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    reports: { type: 'string' },
    'process-only': { type: 'boolean' },
  } });
  const read = values.reports === undefined ? readArchive
    : name => JSON.parse(readFileSync(join(values.reports, name + '.json')));
  if (values['process-only']) {
    independent([...verifySplitTrials(read, '-proc'), ...verifyControls(read)]);
    console.log('Verified two loopback recoveries and both pending controls.');
  } else {
    verifyArchive(read);
    console.log('Verified four recoveries across different miner and wallet tips and both pending controls.');
  }
}
