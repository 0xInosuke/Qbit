// The first process synced a replacement but never issued its receipt.
// The recovery reader and all three nodes must confirm the same payment.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedRenewIds, verifyRenew, verifyRenewTrials } from './verify-return-renew.mjs';
import { archivedGuestVersion } from './verify-spend.mjs';

function checkWorker(trial) {
  checkSource(trial?.controller?.source_sha256, 'lab/payment_renew.py');
  return trial;
}

function project(trial) {
  const { events } = checkWorker(trial);
  assert.ok(Array.isArray(events) && events.length === 113 && events.every(row => row && typeof row === 'object'));
  // Include both wallets in the final audit even when C was not the
  // reader's peer. C's outgoing history independently checks the debit.
  assert.deepEqual(events.slice(107, 110), events.slice(100, 103), 'Payment changed after recovery');
  const controller = structuredClone(trial.controller);
  const { source_sha256, steps, supervisor, renewal, renewalLoss } = controller;
  for (const path of ['lab/renew_reply_trial.py', 'lab/payment_renew_reply.py']) {
    checkSource(source_sha256, path);
    delete source_sha256[path];
  }

  const starts = supervisor?.starts;
  assert.equal(starts?.[8]?.exit, -9);
  assert.equal(steps?.[10]?.exit, -9);
  assert.equal(starts?.[9]?.mode, 'recover-renewal');
  assert.equal(renewal?.acknowledged, false);
  assert.deepEqual(renewalLoss, {
    checkpoint: 'after-directory-sync-before-reply', stop: 'SIGSTOP', signal: 'SIGKILL',
    lockHeld: true, acknowledged: false, journalSha256: renewal.journalSha256, audit: [107, 108, 109],
  });

  // Replay the common transition on a copy. The renewal verifier derives
  // both journal digests from the payment and the blocks mined by B, checks
  // the independent reads on either side of the crash and retains all halts.
  delete controller.renewalLoss;
  starts[8].exit = steps[10].exit = 0;
  starts[9].mode = 'renew';
  renewal.acknowledged = true;
  return { ...trial, events: events.toSpliced(107, 3), controller };
}

export function verifyReply(trial, vm, fork) {
  return verifyRenew(project(trial), vm, fork);
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent lost-reply observations');
}

export function verifyReplyTrials(read, suffix = '') {
  const ids = verifyRenewTrials(name => project(read(name)), suffix);
  independent([...ids, ...archivedRenewIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.32/${name}.json`, import.meta.url)));
  assert.equal(archivedGuestVersion(trial.source_sha256), 30, 'Expected the original dev.32 spending scripts');
  return trial;
}

export function archivedReplyIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyRenew(checkWorker(readArchive(`control-${id}-proc`)), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyReply(readArchive(name), vm, fork));
    }
  }
  independent(ids);
  return ids;
}

export function verifyControls(read = readArchive) {
  const ids = verifyRenewTrials(name => checkWorker(read(name.replace('fork-', 'control-'))), '-proc');
  independent([...ids, ...archivedRenewIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const ids = verifyReplyTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified the lost reply after directory sync at 111, recovery on the same file and one return debit.');
}
