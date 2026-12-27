// The rename succeeded, but the writer died before syncing its directory.
// Only the process that rechecked the payment and synced can issue a receipt.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { hasResettledPair } from './verify-spend.mjs';
import {
  archivedSettleIds, checkCurrentSettleSources, settlementReader, verifySettle, verifySettleTrials,
} from './verify-return-settle.mjs';

const worker = 'lab/payment_resume.py';
const dev28Worker = 'a604f1bff0589164b9d1806461ae4f1646544a2639d67dca42ca1516b3562287';

// Only the newer guest and worker can observe a competing block at 109.
// The saved journal stays byte-identical in both outcomes.
export function interruptedPublication(trial, { reads, exit, decision }) {
  const controller = structuredClone(trial.controller);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, settlement, resume, steps, supervisor: { starts } } = controller;
  checkCurrentSettleSources(source_sha256);
  checkSource(source_sha256, 'lab/resume_trial.py');
  if (hasResettledPair(trial.source_sha256)) assert.equal(source_sha256[worker], dev28Worker, worker);
  else checkSource(source_sha256, worker);
  delete source_sha256['lab/resume_trial.py'];
  delete source_sha256[worker];

  assert.equal(starts.length, 8);
  assert.equal(steps.length, 10);
  assert.equal(starts[6]?.exit, -9);
  assert.equal(steps[8]?.exit, -9);
  assert.equal(settlement?.directorySynced, false);
  assert.equal(settlement.acknowledged, false);
  const { journalSha256 } = settlement;
  assert.deepEqual(resume, {
    checkpoint: 'after-replace-before-directory-sync', stop: 'SIGSTOP', signal: 'SIGKILL',
    lockHeld: true, height: 109, journalSha256, sameFile: true, ...decision,
  });
  assert.deepEqual(starts.pop(), { mode: 'resume', journalSha256, reads, exit });
  assert.deepEqual(steps.pop(), {
    reads, exit, state: 'confirmed', beforeSha256: journalSha256, afterSha256: journalSha256,
  });

  // Replay the completed transition on a copy. The settlement verifier
  // derives the digest from the original signed return and active block.
  delete controller.resume;
  starts[6].exit = steps[8].exit = 0;
  settlement.directorySynced = settlement.acknowledged = true;
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 80);
  // New lookups must return the same miner and wallet observations. Retain
  // the three real halt events for the shared chain and shutdown checks.
  assert.deepEqual(events.slice(75, 77), events.slice(73, 75), 'Recovery observations disagree');
  const controller = interruptedPublication(trial, {
    reads: [75, 76], exit: 0, decision: { outcome: 'reused', directorySynced: true, acknowledged: true },
  });
  return { ...trial, events: events.toSpliced(75, 2), controller };
}

export function verifyResume(trial, vm, fork) {
  return verifySettle(project(trial), vm, fork);
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent recovery observations');
}

export function verifyResumeTrials(read, suffix = '') {
  const ids = verifySettleTrials(name => project(read(name)), suffix);
  independent([...ids, ...archivedSettleIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.28/${name}.json`, import.meta.url)));
  assert.ok(hasResettledPair(trial.source_sha256), 'Expected the original dev.28 spending scripts');
  return trial;
}

export function archivedResumeIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    const control = readArchive(`control-${id}-proc`);
    checkCurrentSettleSources(control.controller?.source_sha256);
    ids.push(...verifySettle(control, false, fork));
    for (const vm of [false, true]) {
      ids.push(...verifyResume(readArchive(`fork-${id}-${vm ? 'vm' : 'proc'}`), vm, fork));
    }
  }
  independent(ids);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const load = settlementReader(read);
  const ids = verifyResumeTrials(load);
  const controls = verifySettleTrials(name => {
    const trial = load(name.replace('fork-', 'control-'));
    checkCurrentSettleSources(trial?.controller?.source_sha256);
    return trial;
  }, '-proc');
  independent([...ids, ...controls, ...archivedSettleIds()]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified recovery of the unchanged journal at 109 after the writer stopped before directory sync.');
}
