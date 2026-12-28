// Check a refusal on the very first miner and wallet reads. Keep the
// three-node snapshots for the depth verifier to reconstruct independently.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as depth from './verify-return-depth.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { verifyMoving } from './verify-return-moving.mjs';
import { recoveryArchiveIds } from './verify-return-reconfirm.mjs';
import { verifySplit } from './verify-return-split.mjs';

const mode = 'recover-split';
const sources = ['lab/payment_moving.py', 'lab/payment_split.py', 'lab/split_trial.py', 'lab/first_trial.py'];

function checkFirstPair(events, controller) {
  const { steps, supervisor: { starts }, reconfirmation } = controller;
  const wallet = events[113].id === 'A' ? 0 : 2;
  // B's read precedes the extension at 126. Only the locked wallet
  // responds after that extension, before a new reader starts.
  assert.deepEqual(events[125], events[123]);
  assert.deepEqual(events[130], events[127 + wallet]);

  const old = controller.renewal.journalSha256;
  const reads = [125, 130];
  assert.deepEqual(starts[10], { mode, journalSha256: old, reads, exit: 79 });
  assert.deepEqual(steps[12], {
    reads, exit: 79, state: 'confirmed', beforeSha256: old, afterSha256: old,
  });
  assert.deepEqual(reconfirmation.split, {
    outcome: 'split', minerHeight: 114, walletHeight: 115, exit: 79,
    sameFile: true, acknowledged: false, journalSha256: old,
  });
  assert.deepEqual(reconfirmation.startedAfter, [124, 130, 138]);
  assert.deepEqual(reconfirmation.audit, [141, 142, 143]);

  // Only the two failed reads are removed. Validate the original positions
  // before translating later indices into the stable depth schedule.
  const shift = positions => positions.map(position => position - reads.length);
  for (const [index, expected] of [[11, [131, 132, 133, 134]], [12, [139, 140]]]) {
    for (const row of [starts[index], steps[index + 2]]) {
      assert.deepEqual(row?.reads, expected);
      row.reads = shift(expected);
    }
  }
  starts.splice(10, 1);
  steps.splice(12, 1);
  delete reconfirmation.split;
  reconfirmation.startedAfter = shift(reconfirmation.startedAfter.slice(1));
  reconfirmation.audit = shift(reconfirmation.audit);
  return [...events.slice(0, 125), ...events.slice(126, 130), ...events.slice(131)];
}

function project(trial, control) {
  const controller = structuredClone(trial?.controller);
  assert.ok(controller?.reconfirmation && controller.renewal);
  assert.ok(Array.isArray(controller.steps) && Array.isArray(controller.supervisor?.starts));
  assert.ok(Array.isArray(trial.events) && trial.events.length === (control ? 127 : 147));
  assert.ok(trial.events.every(row => row && typeof row === 'object'));
  for (const path of sources) {
    checkSource(controller.source_sha256, path);
    delete controller.source_sha256[path];
  }
  const events = control ? trial.events : checkFirstPair(trial.events, controller);
  for (const start of controller.supervisor.starts.slice(10)) {
    assert.equal(start?.mode, mode);
    start.mode = 'recover-depth';
  }
  return { ...trial, events, controller };
}

export function verifyFirst(trial, vm, fork, control = false) {
  return depth.verifyDepth(project(trial, control), vm, fork, control);
}

function readArchive(name, version = 39) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent first pair observations');
}

function checkArchive(ids) {
  // Depth already checks the earlier histories. Include both roles, both
  // topologies and the pending controls from each subsequent exercise.
  const previous = [[36, depth.verifyDepth], [37, verifyMoving], [38, verifySplit]];
  const priorIds = previous.flatMap(([version, verify]) =>
    recoveryArchiveIds(name => readArchive(name, version), verify));
  independent([...ids, ...priorIds]);
  return ids;
}

export function verifyFirstTrials(read, suffix = '') {
  return checkArchive(depth.verifyDepthTrials(name => project(read(name), false), suffix));
}

export function verifyControls(read = readArchive) {
  return checkArchive(depth.verifyControls(name => project(read(name), true)));
}

export function verifyArchive(read = readArchive) {
  const ids = verifyFirstTrials(read);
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
    independent([...verifyFirstTrials(read, '-proc'), ...verifyControls(read)]);
    console.log('Verified two loopback recoveries after an initial split and both pending controls.');
  } else {
    verifyArchive(read);
    console.log('Verified four recoveries after an initial split and both pending controls.');
  }
}
