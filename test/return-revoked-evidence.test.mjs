import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifySettle } from '../lab/verify-return-settle.mjs';
import { archivedResumeIds, verifyResume, verifyResumeTrials } from '../lab/verify-return-settle-resume.mjs';
import {
  verifyArchive, verifyControls, verifyRevoked, verifyRevokedTrials,
} from '../lab/verify-return-revoked.mjs';

function read(name, version = 29) {
  const path = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(change) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { settlement, resume, steps, supervisor: { starts } } = controller;
        const proofs = [events[77], ...events.slice(79, 84)];
        change({ trial, controller, settlement, resume, steps, starts, events, proofs });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyRevoked(trial, vm, fork), assert.AssertionError, String(change));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('the fourth fork starts from the published 109 with exactly one wallet isolated', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events[75].tip = events[58].tip);
    reject(({ events }) => events[75].connections = 1);
    reject(({ events }) => events[76].connections = 2);
    reject(({ events }) => events[77].networkactive = true);
    reject(({ events }) => events[77].id = 'B');
    reject(({ events }) => events[78].pending = 0);
    reject(({ events }) => events[78].tip = events[75].tip);
    reject(({ events }) => events.splice(79, 1));
    if (vm) {
      reject(({ events }) => events[76].channels.pop());
      reject(({ events }) => events[78].boot = events[80].boot);
    } else {
      reject(({ events }) => events[77].channels = []);
    }
  });
});

test('matching peer replies must identify both inactive inclusions and their active parents', () => {
  cases(reject => {
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.active = true));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.hash = row.previous));
    reject(({ events, proofs }) => proofs.forEach(row => row.inclusion.previous = events[60].previous));
    reject(({ proofs }) => proofs.forEach(row => row.block107 = row.orphan107));
    reject(({ proofs }) => proofs.forEach(row => row.orphan107 = row.branch.orphan));
    reject(({ proofs }) => proofs.forEach(row => row.previous = row.inclusion.hash));
    reject(({ proofs }) => proofs.forEach(row => row.previous = row.tip));
    reject(({ events, proofs }) => proofs.forEach(row => row.utxoHash = events[70].utxoHash));
    reject(({ events }) => events.slice(77).forEach(row => row.chainwork = events[69].chainwork));
    reject(({ events }) => events.slice(77).forEach(row => row.tip = '0'.repeat(64)));
  });
});

test('all three nodes must retain the original pending transaction and both wallets must reverse the credit', () => {
  cases(reject => {
    for (const [key, value] of [
      ['txid', 'a'.repeat(64)], ['signedDigest', 'b'.repeat(64)], ['feeSats', 5_820],
      ['replacementTransactions', 2], ['tipTransactions', 2], ['confirmations', 1], ['verified', false],
    ]) {
      reject(({ proofs }) => proofs.forEach(row => row[key] = value));
    }
    reject(({ events }) => events.slice(77).forEach(row => row.pending = 0));
    reject(({ events }) => events[79].pendingSats--);
    reject(({ events }) => events[80].walletCount++);
    reject(({ events }) => events[81].spendableSats += 2_910);
    reject(({ events }) => events[83].walletConfirmations = 1);
  });
});

test('the fresh reader must consult B and the connected locked wallet before refusing the receipt', () => {
  cases(reject => {
    reject(({ events }) => events[82] = events[73]);
    reject(({ events }) => events[83].walletLocked = false);
    reject(({ events }) => events[83].id = events[77].id);
    reject(({ starts, steps }) => starts[7].reads = steps[9].reads = [73, 74]);
    reject(({ starts, steps }) => starts[7].reads = steps[9].reads = [80, 81]);
    reject(({ starts, steps }) => starts[7].exit = steps[9].exit = 0);
    reject(({ starts }) => starts[7].mode = 'settle');
    reject(({ starts }) => starts.push(starts[7]));
    reject(({ settlement }) => settlement.acknowledged = true);
    reject(({ settlement }) => settlement.directorySynced = true);
    reject(({ resume }) => resume.lockHeld = false);
    reject(({ resume }) => resume.checkpoint = 'after-directory-sync-before-reply');
    reject(({ resume }) => resume.acknowledged = true);
    reject(({ resume }) => resume.outcome = 'reused');
    reject(({ resume }) => resume.pending = false);
    reject(({ resume }) => resume.directorySynced = true);
    reject(({ resume }) => resume.sameFile = false);
    reject(({ resume }) => resume.sendCalls = 1);
  });
});

test('the unchanged journal names the inactive 109 even when all recorded hashes agree on another block', () => {
  cases(reject => {
    reject(({ steps }) => steps[9].afterSha256 = steps[8].beforeSha256);
    reject(({ steps }) => steps[9].state = 'unknown');
    reject(({ events, starts, steps, settlement, resume }) => {
      const { txid, signedDigest, previous } = events[82];
      const digest = journalHash({ txid, signedDigest, version: 1, state: 'confirmed', height: 109, blockHash: previous });
      starts[7].journalSha256 = settlement.journalSha256 = resume.journalSha256 = digest;
      steps[8].afterSha256 = steps[9].beforeSha256 = steps[9].afterSha256 = digest;
    });
  });
});

test('the 110 refusal retains the earlier interruption, real shutdown and independent VM identities', () => {
  cases((reject, { original, vm, fork }) => {
    const copy = structuredClone(original);
    verifyRevoked(original, vm, fork);
    assert.deepEqual(original, copy);
    assert.throws(() => verifyResume(original, vm, fork), assert.AssertionError);
    assert.throws(() => verifyRevoked(original, !vm, fork), assert.AssertionError);
    reject(({ controller }) => controller.lostReply.recovery.acknowledged = true);
    reject(({ starts, steps }) => starts[6].exit = steps[8].exit = 0);
    reject(({ events }) => events[84].tip = events[69].tip);
    reject(({ events }) => events[85].pending = 0);
    reject(({ events }) => events[86].daemonStopped = false);
    if (vm) reject(({ trial }) => trial.all_guests_powered_off = false);
  });
});

test('the old guest and reader can recover an active 109 only as a pair and cannot attest to revocation', () => {
  const guest = 'lab/spend-guest.mjs';
  const worker = 'lab/payment_resume.py';
  cases((reject, { name, original, vm, fork }) => {
    const previous = read(name, 28);
    verifyResume(previous, vm, fork);
    reject(({ controller }) => delete controller.source_sha256['lab/revoked_trial.py']);
    reject(({ controller }) => controller.source_sha256[worker] = previous.controller.source_sha256[worker]);
    reject(({ trial }) => trial.source_sha256[guest] = previous.source_sha256[guest]);
    reject(({ trial, controller }) => {
      trial.source_sha256[guest] = previous.source_sha256[guest];
      controller.source_sha256[worker] = previous.controller.source_sha256[worker];
    });
    const mixed = structuredClone(previous);
    mixed.controller.source_sha256[worker] = original.controller.source_sha256[worker];
    assert.throws(() => verifyResume(mixed, vm, fork), assert.AssertionError);
    previous.source_sha256[guest] = original.source_sha256[guest];
    assert.throws(() => verifyResume(previous, vm, fork), assert.AssertionError);
    const oldPublisher = read(name, 27);
    oldPublisher.source_sha256[guest] = original.source_sha256[guest];
    assert.throws(() => verifySettle(oldPublisher, vm, fork), assert.AssertionError);
  });
  const mixed = name => name === 'fork-a-proc' ? read(name, 28) : read('control-c-proc');
  assert.throws(() => verifyResumeTrials(mixed, '-proc'), /Mixed settlement script revisions/);
  assert.throws(() => verifyControls(() => read('fork-a-proc', 28)), /spend-guest/);
});

test('a fresh revocation must be independent of the controls and the previous 109 recovery runs', () => {
  const ids = verifyArchive();
  assert.equal(new Set(ids).size, ids.length);
  assert.throws(() => verifyRevokedTrials(read, '-other'), assert.AssertionError);
  const prior = new Set(archivedResumeIds());
  for (const name of ['fork-a-vm', 'fork-c-proc', 'control-c-proc']) {
    assert.ok(prior.has(read(name, 28).events.at(-1).tip));
  }
  const trial = read('fork-a-proc');
  const reused = read('control-c-proc', 28).events[71].utxoHash;
  for (const row of [trial.events[77], ...trial.events.slice(79, 84)]) row.utxoHash = reused;
  verifyRevoked(trial, false, 'A');
  const repeated = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyRevokedTrials(repeated, '-proc'), /independent/);
});
