// B and the locked wallet must agree on both sides of the 111 boundary.
// A new reader then checks the same inclusion before reusing its receipt.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedPoolIds, verifyPool, verifyPoolTrials } from './verify-return-pool.mjs';

// The original dev.31 worker had no interruption point at height 111.
// Replay its ordinary renewal reports without trusting it for a lost reply.
const worker = 'lab/payment_renew.py';
const dev31Worker = '3e2f60392cb957faf49be1d981c323ab6d2219bf8f0bee8606d5305b19060f1f';

function checkPublication(trial) {
  const controller = structuredClone(trial.controller);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, steps, supervisor: { starts } } = controller;
  checkSource(source_sha256, 'lab/renew_trial.py');
  if (source_sha256[worker] !== dev31Worker) checkSource(source_sha256, worker);
  delete source_sha256['lab/renew_trial.py'];
  delete source_sha256[worker];

  // Derive both digests from the original signed payment and the blocks
  // mined by B, independent of what either reader reported.
  const { events } = trial;
  const { txid, signedDigest } = events[80];
  const record = { version: 1, state: 'confirmed', txid, signedDigest };
  const old = journalHash({ ...record, height: 109, blockHash: events[69].tip });
  const current = journalHash({ ...record, height: 111, blockHash: events[99].tip });
  assert.notEqual(old, current);
  assert.equal(controller.resume?.journalSha256, old);

  const publish = [97, 98, 103, 104];
  const retry = [105, 106];
  assert.deepEqual(starts.splice(8), [
    { mode: 'renew', journalSha256: old, reads: publish, exit: 0 },
    { mode: 'renew', journalSha256: current, reads: retry, exit: 0 },
  ]);
  assert.deepEqual(steps.splice(10), [
    { reads: publish, exit: 0, state: 'confirmed', beforeSha256: old, afterSha256: current },
    { reads: retry, exit: 0, state: 'confirmed', beforeSha256: current, afterSha256: current },
  ]);
  const receipt = { height: 111, journalSha256: current, directorySynced: true, acknowledged: true };
  assert.deepEqual(controller.renewal, { ...receipt, outcome: 'replaced', sameFile: false });
  assert.deepEqual(controller.retry, { ...receipt, outcome: 'reused', sameFile: true });
  delete controller.renewal;
  delete controller.retry;
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 110 && events.every(row => row && typeof row === 'object'));
  // The earlier refusal binds the wallet role to the peer that stayed online.
  const online = events[83].id;
  assert.ok(online === 'A' || online === 'C');
  const wallet = online === 'A' ? 0 : 2;
  assert.deepEqual(events.slice(97, 99), [events[95], events[94 + wallet]]);
  const confirmed = [events[101], events[100 + wallet]];
  assert.deepEqual(events.slice(103, 105), confirmed);
  assert.deepEqual(events.slice(105, 107), confirmed);

  // Only the six additional lookups are removed. The pool verifier checks
  // the original crash, relay, all three audits and all three shutdowns.
  const prefix = [...events.slice(0, 97), ...events.slice(99, 103), ...events.slice(107)];
  return { ...trial, events: prefix, controller: checkPublication(trial) };
}

export function verifyRenew(trial, vm, fork) {
  return verifyPool(project(trial), vm, fork);
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent receipt renewal observations');
}

export function verifyRenewTrials(read, suffix = '') {
  let revision;
  const ids = verifyPoolTrials(name => {
    const trial = read(name);
    const current = trial?.controller?.source_sha256?.[worker];
    revision ??= current;
    assert.equal(current, revision, 'Mixed renewal worker revisions');
    return project(trial);
  }, suffix);
  independent([...ids, ...archivedPoolIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.31/${name}.json`, import.meta.url)));
  if (name.startsWith('fork-')) assert.equal(trial.controller?.source_sha256?.[worker], dev31Worker, worker);
  return trial;
}

export function archivedRenewIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyPool(readArchive(`control-${id}-proc`), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyRenew(readArchive(name), vm, fork));
    }
  }
  independent(ids);
  return ids;
}

export function verifyControls(read = readArchive) {
  const ids = verifyPoolTrials(name => read(name.replace('fork-', 'control-')), '-proc');
  independent([...ids, ...archivedPoolIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const ids = verifyRenewTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified replacement of the displaced receipt and reuse of the same journal at 111.');
}
