// A single reader saw two different tips. Check every discarded read and
// its refusal before replaying the stable recovery with the depth verifier.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as depth from './verify-return-depth.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { recoveryArchiveIds } from './verify-return-reconfirm.mjs';

const mode = 'recover-moving';

function checkAdvance(events, controller) {
  const { steps, supervisor: { starts }, reconfirmation } = controller;
  const wallet = events[113].id === 'A' ? 0 : 2;
  // The full three-node snapshots on either side of B's extension survive
  // projection. Each pair must match its own snapshot, including guest IDs.
  const pair = start => [events[start + 1], events[start + wallet]];
  assert.deepEqual(events.slice(125, 127), pair(122));
  assert.deepEqual(events.slice(131, 133), pair(128));

  // The prefix verifier independently reconstructs the journal for 111.
  const old = controller.renewal.journalSha256;
  const reads = [125, 126, 131, 132];
  assert.deepEqual(starts[10], { mode, journalSha256: old, reads, exit: 78 });
  assert.deepEqual(steps[12], {
    reads, exit: 78, state: 'confirmed', beforeSha256: old, afterSha256: old,
  });
  assert.deepEqual(reconfirmation.moving, {
    outcome: 'advanced', fromHeight: 114, toHeight: 115, exit: 78,
    sameFile: true, acknowledged: false, journalSha256: old,
  });
  assert.deepEqual(reconfirmation.startedAfter, [124, 132, 140]);
  assert.deepEqual(reconfirmation.audit, [143, 144, 145]);

  // Only the two fresh processes come after both removed read pairs.
  // Require their actual positions before translating the four-index offset.
  for (const [index, expected] of [[11, [133, 134, 135, 136]], [12, [141, 142]]]) {
    for (const row of [starts[index], steps[index + 2]]) {
      assert.deepEqual(row?.reads, expected);
      row.reads = expected.map(position => position - 4);
    }
  }
  starts.splice(10, 1);
  steps.splice(12, 1);
  delete reconfirmation.moving;
  reconfirmation.startedAfter = [128, 136];
  reconfirmation.audit = [139, 140, 141];
  return [...events.slice(0, 125), ...events.slice(127, 131), ...events.slice(133)];
}

function project(trial, control) {
  const controller = structuredClone(trial?.controller);
  assert.ok(controller?.reconfirmation && controller.renewal);
  assert.ok(Array.isArray(controller.steps) && Array.isArray(controller.supervisor?.starts));
  assert.ok(Array.isArray(trial.events) && trial.events.length === (control ? 127 : 149));
  assert.ok(trial.events.every(row => row && typeof row === 'object'));
  for (const path of ['lab/moving_trial.py', 'lab/payment_moving.py']) {
    checkSource(controller.source_sha256, path);
    delete controller.source_sha256[path];
  }
  const events = control ? trial.events : checkAdvance(trial.events, controller);
  for (const start of controller.supervisor.starts.slice(10)) {
    assert.equal(start?.mode, mode);
    start.mode = 'recover-depth';
  }
  return { ...trial, events, controller };
}

export function verifyMoving(trial, vm, fork, control = false) {
  return depth.verifyDepth(project(trial, control), vm, fork, control);
}

function readArchive(name, version = 37) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent moving tip observations');
}

function checkArchive(ids) {
  const previous = recoveryArchiveIds(name => readArchive(name, 36), depth.verifyDepth);
  independent([...ids, ...previous]);
  return ids;
}

export function verifyMovingTrials(read, suffix = '') {
  return checkArchive(depth.verifyDepthTrials(name => project(read(name), false), suffix));
}

export function verifyControls(read = readArchive) {
  return checkArchive(depth.verifyControls(name => project(read(name), true)));
}

export function verifyArchive(read = readArchive) {
  const ids = verifyMovingTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified refusal across tips 114 and 115, recovery at 115, reuse at 116 and both pending controls.');
}
