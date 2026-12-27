// Block 111 was active when the writer died. The replacement reader
// must use its own observations before deciding whether to issue a receipt.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedPoolIds, verifyPool, verifyPoolPrefixes } from './verify-return-pool.mjs';
import { archivedRenewIds } from './verify-return-renew.mjs';
import { archivedReplyIds, verifyReply, verifyReplyTrials } from './verify-return-renew-reply.mjs';
import { archivedGuestVersion, checkSpendingGuest } from './verify-spend.mjs';

function checkReader(trial) {
  checkSpendingGuest(trial?.source_sha256, 33);
  const controller = structuredClone(trial.controller);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  for (const path of ['lab/renew_check_trial.py', 'lab/payment_renew_check.py']) {
    checkSource(controller.source_sha256, path);
    delete controller.source_sha256[path];
  }
  assert.equal(controller.supervisor.starts[9]?.mode, 'check-renewal');
  return controller;
}

function checkRefusal(trial) {
  const controller = checkReader(trial);
  const { source_sha256, steps, supervisor: { starts }, renewal, renewalLoss, retry } = controller;
  for (const path of ['lab/renew_trial.py', 'lab/payment_renew.py',
    'lab/renew_reply_trial.py', 'lab/payment_renew_reply.py']) {
    checkSource(source_sha256, path);
    delete source_sha256[path];
  }

  // Recompute the record from the original transaction and B's blocks.
  // The writer advanced the journal exactly once. The reader kept it intact.
  const { events } = trial;
  const { txid, signedDigest } = events[80];
  const record = { version: 1, state: 'confirmed', txid, signedDigest };
  const old = journalHash({ ...record, height: 109, blockHash: events[69].tip });
  const current = journalHash({ ...record, height: 111, blockHash: events[99].tip });
  assert.equal(controller.resume?.journalSha256, old);
  assert.notEqual(current, old);
  const publish = [97, 98, 103, 104];
  const reads = [112, 113];
  assert.deepEqual(starts.splice(8), [
    { mode: 'renew', journalSha256: old, reads: publish, exit: -9 },
    { mode: 'check-renewal', journalSha256: current, reads, exit: 77 },
  ]);
  assert.deepEqual(steps.splice(10), [
    { reads: publish, exit: -9, state: 'confirmed', beforeSha256: old, afterSha256: current },
    { reads, exit: 77, state: 'confirmed', beforeSha256: current, afterSha256: current },
  ]);
  assert.deepEqual(renewal, {
    outcome: 'replaced', height: 111, journalSha256: current, directorySynced: true,
    acknowledged: false, sameFile: false,
  });
  assert.deepEqual(renewalLoss, {
    checkpoint: 'after-directory-sync-before-reply', stop: 'SIGSTOP', signal: 'SIGKILL',
    lockHeld: true, acknowledged: false, journalSha256: current, audit: [114, 115, 116],
  });
  assert.deepEqual(retry, {
    outcome: 'displaced', height: 111, tipHeight: 112, confirmations: 0, pending: true,
    journalSha256: current, directorySynced: false, acknowledged: false, sameFile: true,
  });
  delete controller.renewal;
  delete controller.renewalLoss;
  delete controller.retry;
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 120 && events.every(row => row && typeof row === 'object'));
  const controller = checkRefusal(trial);
  // Compare both sides of the lost publication with the same B and wallet
  // that witnessed the previous displacement. The pool verifier checks their roles.
  assert.deepEqual(events.slice(97, 99), events.slice(82, 84));
  const online = events[83].id === 'A' ? 100 : 102;
  assert.deepEqual(events.slice(103, 105), [events[101], events[online]]);

  const saved = { height: 111, tip: events[99].tip, chainwork: 'e0'.padStart(64, '0'), pending: 0 };
  const { previous, tip, utxoHash } = events[107];
  const ids = [previous, tip, utxoHash];
  for (const value of ids) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 112, tip, chainwork: 'e2'.padStart(64, '0'), pending: 1 };
  const inclusion = { height: 111, hash: saved.tip, previous: events[77].tip, active: false };

  // The balances return to the pending state at 110. The same debit
  // loses its block reference but keeps its identity, amount and fee.
  function displaced(row, event = 'renewal-displaced') {
    const proof = {
      ...row, ...active, event, previous, utxoHash, inclusion,
      block109: events[77].previous, orphan109: events[69].tip,
    };
    if (row.id === 'C') proof.debit = { ...events[102].debit, confirmations: 0, blockHash: null };
    return proof;
  }
  assert.deepEqual(events[105], { ...events[75], ...saved });
  assert.deepEqual(events[106], { ...events[76], ...saved });
  assert.deepEqual(events[107], displaced(events[77], 'displace-renewal'));
  assert.deepEqual(events[108], { ...events[78], ...active });
  assert.deepEqual(events.slice(109, 114), events.slice(79, 84).map(row => displaced(row)));
  assert.deepEqual(events.slice(114, 117), events.slice(109, 112));

  // Check the real halts at 112 before replaying the common pool prefix.
  // Preserve each guest's actual shutdown identity, links and stop flag.
  const halts = events.slice(117).map(row => {
    const { height, tip, chainwork, pending } = row;
    assert.deepEqual({ height, tip, chainwork, pending }, active);
    return { ...row, ...saved };
  });
  const prefix = [...events.slice(0, 97), ...events.slice(99, 103), ...halts];
  return { run: { ...trial, events: prefix, controller }, ids };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent renewal checks');
  return ids;
}

export function verifyCheck(trial, vm, fork) {
  const { run, ids } = project(trial);
  return independent([...verifyPool(run, vm, fork), ...ids]);
}

export function verifyCheckTrials(read, suffix = '') {
  return verifyCheckPrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyCheckPrefixes(read, suffix) {
  const ids = verifyPoolPrefixes(name => {
    const { run, ids: continuation } = read(name);
    const prefix = project(run);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedPoolIds(), ...archivedRenewIds(), ...archivedReplyIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.33/${name}.json`, import.meta.url)));
  assert.equal(archivedGuestVersion(trial.source_sha256), 33, 'Expected the original dev.33 spending scripts');
  return trial;
}

function unchanged(trial) {
  const controller = checkReader(trial);
  // Only the reader name changes for a recovery on the unchanged branch.
  controller.supervisor.starts[9].mode = 'recover-renewal';
  return { ...trial, controller };
}

export function archivedCheckIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyReply(unchanged(readArchive(`control-${id}-proc`)), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyCheck(readArchive(name), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyControls(read = readArchive) {
  const ids = verifyReplyTrials(name => unchanged(read(name.replace('fork-', 'control-'))), '-proc');
  independent([...ids, ...archivedReplyIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const ids = verifyCheckTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified refusal of the displaced receipt at 112 and reuse of the active receipt at 111.');
}
