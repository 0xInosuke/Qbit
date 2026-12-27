// The writer synced the new confirmation but died before replying. Only
// the next process can acknowledge the payment after two fresh lookups.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { hasSettlementPair } from './verify-spend.mjs';
import {
  archivedReconciliationIds, verifyReconcile, verifyReconcilePrefixes,
} from './verify-return-reconcile.mjs';

// The final process can acknowledge the original block or report that it
// was displaced. Either outcome must preserve the synced journal bytes.
export function publicationPrefix(original, { mode, reads, exit, recovery }) {
  const controller = structuredClone(original);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, reconciliation, lostReply, steps, supervisor: { starts } } = controller;
  // Recovery requires the worker with the stop hook, even though the
  // common verifier also accepts its predecessor for the dev.23 archive.
  checkSource(source_sha256, 'lab/payment_reconcile.py');
  for (const path of ['lab/reconcile_ack_trial.py', 'lab/payment_reconcile_ack.py']) {
    checkSource(source_sha256, path);
    delete source_sha256[path];
  }

  assert.equal(starts.length, 6);
  assert.equal(steps.length, 8);
  assert.equal(starts[4]?.exit, -9);
  assert.equal(steps[6]?.exit, -9);
  assert.equal(reconciliation?.acknowledged, false);
  const { journalSha256 } = reconciliation;
  assert.deepEqual(lostReply, {
    checkpoint: 'after-directory-sync-before-reply', stop: 'SIGSTOP', signal: 'SIGKILL',
    lockHeld: true, acknowledged: false, journalSha256,
    recovery,
  });
  assert.deepEqual(starts.pop(), { mode, journalSha256, reads, exit });
  assert.deepEqual(steps.pop(), {
    reads, exit, state: 'confirmed', beforeSha256: journalSha256, afterSha256: journalSha256,
  });

  // Adapt only the copy to the previous successful publication boundary.
  // Its verifier derives the digest from the signed return and active block
  // and checks directory sync, the publisher's four reads and actual halts.
  delete controller.lostReply;
  starts[4].exit = steps[6].exit = 0;
  reconciliation.acknowledged = true;
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 63);
  assert.deepEqual(events.slice(58, 60), events.slice(56, 58), 'Recovery observations disagree');
  const controller = publicationPrefix(trial.controller, {
    mode: 'recover-confirmed', reads: [58, 59], exit: 0,
    recovery: { outcome: 'reused', height: 107, sameFile: true, acknowledged: true },
  });
  return { ...trial, events: events.toSpliced(58, 2), controller };
}

export function verifyReconcileAck(trial, vm, fork) {
  return verifyReconcile(project(trial), vm, fork);
}

export function verifyReconcileAckTrials(read, suffix = '') {
  return verifyReconcileAckPrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyReconcileAckPrefixes(read, suffix) {
  const ids = verifyReconcilePrefixes(name => {
    const { run, ids } = read(name);
    return { run: project(run), ids };
  }, suffix);
  const all = [...ids, ...archivedReconciliationIds()];
  assert.equal(new Set(all).size, all.length, 'Expected independent payment recovery observations');
  return ids;
}

function readArchive(name) {
  const url = new URL(`../evidence/v0.12-dev.24/${name}.json`, import.meta.url);
  const trial = JSON.parse(readFileSync(url));
  assert.ok(hasSettlementPair(trial.source_sha256), 'Expected the original dev.24 spending scripts');
  return trial;
}

export function archivedReceiptIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyReconcile(readArchive(`control-${id}-proc`), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyReconcileAck(readArchive(name), vm, fork));
    }
  }
  return ids;
}

export function verifyArchive() {
  return verifyReconcileAckTrials(readArchive);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified an interrupted reply and recovery of the same synchronized confirmation.');
}
