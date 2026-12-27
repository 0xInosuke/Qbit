import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { archivedRenewIds, verifyRenew, verifyRenewTrials } from '../lab/verify-return-renew.mjs';
import {
  verifyArchive, verifyControls, verifyReply, verifyReplyTrials,
} from '../lab/verify-return-renew-reply.mjs';

function read(name, version = 32) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(change) {
        const trial = structuredClone(original);
        const { events, controller } = trial;
        const { steps, supervisor: { starts }, renewal, renewalLoss, retry } = controller;
        change({ events, controller, steps, starts, renewal, loss: renewalLoss, retry });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyReply(trial, vm, fork), assert.AssertionError, String(change));
      }
      check(reject, { vm, fork, original });
    }
  }
}

test('the renewal writer was killed under lock after directory sync with no reply', () => {
  cases(reject => {
    reject(({ renewal }) => renewal.directorySynced = false);
    reject(({ renewal }) => renewal.acknowledged = true);
    reject(({ renewal }) => renewal.sameFile = true);
    reject(({ controller }) => delete controller.renewalLoss);
    reject(({ loss }) => loss.checkpoint = 'after-replace-before-directory-sync');
    reject(({ loss }) => loss.stop = 'SIGCONT');
    reject(({ loss }) => loss.signal = 'SIGTERM');
    reject(({ loss }) => loss.acknowledged = true);
    reject(({ loss }) => loss.lockHeld = false);
    reject(({ loss }) => loss.receipt = true);
    reject(({ starts }) => starts[8].exit = 0);
    reject(({ steps }) => steps[10].exit = 0);
    reject(({ starts, steps }) => starts[8].exit = steps[10].exit = 77);
  });
});

test('the new process reopens the published file and reads the miner and locked wallet again', () => {
  cases(reject => {
    reject(({ starts }) => starts[8].mode = 'recover-renewal');
    reject(({ starts }) => starts[9].mode = 'renew');
    reject(({ starts }) => starts[9].journalSha256 = starts[8].journalSha256);
    reject(({ steps }) => steps[11].beforeSha256 = steps[10].beforeSha256);
    reject(({ starts, steps }) => starts[9].reads = steps[11].reads = [103, 104]);
    reject(({ starts, steps }) => starts[9].reads = steps[11].reads = [105]);
    reject(({ starts, steps }) => starts[9].exit = steps[11].exit = -9);
    reject(({ events }) => events[105].tip = events[69].tip);
    reject(({ events }) => events[106].walletLocked = false);
    reject(({ events }) => events[106].walletConfirmations = 0);
    reject(({ retry }) => retry.acknowledged = false);
    reject(({ retry }) => retry.directorySynced = false);
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.outcome = 'replaced');
    reject(({ retry }) => retry.sendCalls = 1);
  });
});

test('the crash and retry bind the exact journal at 111 even if all reported hashes agree', () => {
  cases(reject => {
    reject(({ loss, controller }) => loss.journalSha256 = controller.resume.journalSha256);
    reject(({ events, loss, renewal, retry, starts, steps }) => {
      const { txid, signedDigest } = events[95];
      const wrong = journalHash({
        version: 1, state: 'confirmed', txid, signedDigest, height: 111, blockHash: events[69].tip,
      });
      loss.journalSha256 = renewal.journalSha256 = retry.journalSha256 = wrong;
      starts[9].journalSha256 = steps[10].afterSha256 = steps[11].beforeSha256 = steps[11].afterSha256 = wrong;
    });
  });
});

test('the post-recovery audit requires a fresh account of all three nodes before shutdown', () => {
  cases((reject, { vm }) => {
    reject(({ loss }) => loss.audit = [100, 101, 102]);
    reject(({ loss }) => loss.audit = [107, 108]);
    reject(({ events }) => events.splice(107, 3));
    reject(({ events }) => events[107] = events[109]);
    reject(({ events }) => events[107].spendableSats -= 2_910);
    reject(({ events }) => events[108].utxoHash = events[80].utxoHash);
    reject(({ events }) => events[108].verified = false);
    reject(({ events }) => events[109].pendingSats = 1);
    for (const [index, otherGuest] of [[107, 108], [108, 109], [109, 107]]) {
      reject(({ events }) => events[index].previous = events[69].tip);
      reject(({ events }) => events[index].signedDigest = events[39].credit.signedDigest);
      if (vm) reject(({ events }) => events[index].boot = events[otherGuest].boot);
    }
    reject(({ events }) => events[110].tip = events[69].tip);
    reject(({ events }) => events[111].height = 109);
    reject(({ events }) => events[112].daemonStopped = false);
  });
});

test('a repeated debit or fee is invalid even if every confirmation agrees', () => {
  cases(reject => {
    reject(({ events }) => events[109].debit.sends = 2);
    reject(({ events }) => events[109].debit.feeSats *= 2);
    for (const field of ['sends', 'debitSats', 'feeSats', 'changeSats']) {
      reject(({ events }) => {
        for (const row of events.slice(100, 110)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => events[90].sendCalls = 2);
    reject(({ events }) => events[91].txReceivedBytes = 0);
  });
});

test('lost replies and ordinary renewals have distinct evidence and preserve their input reports', () => {
  cases((reject, { original, vm, fork }) => {
    const copy = structuredClone(original);
    verifyReply(original, vm, fork);
    assert.deepEqual(original, copy);
    assert.throws(() => verifyReply(original, !vm, fork), assert.AssertionError);
    assert.throws(() => verifyReply(original, vm, fork === 'A' ? 'C' : 'A'), assert.AssertionError);
    assert.throws(() => verifyRenew(original, vm, fork), assert.AssertionError);
    reject(({ controller }) => delete controller.lostReply);
    reject(({ controller }) => controller.resume.acknowledged = true);
    reject(({ events }) => events[87].inputUnspent = false);
  });
});

test('the interruption, worker, driver and controls require current sources', () => {
  const worker = 'lab/payment_renew.py';
  const historical = read('fork-a-proc', 31);
  const old = historical.controller.source_sha256[worker];
  verifyRenew(historical, false, 'A');
  cases(reject => {
    for (const path of [worker, 'lab/payment_renew_reply.py', 'lab/renew_reply_trial.py', 'lab/renew_trial.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
      reject(({ controller }) => controller.source_sha256[path] = '0'.repeat(64));
    }
    reject(({ controller }) => controller.source_sha256[worker] = old);
    reject(({ controller }) => controller.source_sha256['lab/unexpected.py'] = old);
  });
  assert.throws(() => verifyControls(name => {
    const control = read(name);
    control.controller.source_sha256[worker] = old;
    return control;
  }), /payment_renew\.py/);
  const mixed = name => name === 'fork-a-proc' ? historical : read('control-c-proc');
  assert.throws(() => verifyRenewTrials(mixed, '-proc'), /Mixed renewal worker revisions/);
});

test('a prior confirmation cannot stand in for a new payment or a control', () => {
  const ids = verifyArchive();
  const previous = archivedRenewIds();
  assert.equal(new Set([...ids, ...previous]).size, ids.length + previous.length);
  const trial = read('fork-a-proc');
  const reused = read('fork-c-vm', 31).events[101].utxoHash;
  for (const row of trial.events.slice(100, 110)) row.utxoHash = reused;
  verifyReply(trial, false, 'A');
  const repeat = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyReplyTrials(repeat, '-proc'), /independent/);
  assert.throws(() => verifyReplyTrials(read, '-other'), assert.AssertionError);
  assert.throws(() => verifyReply(read('control-a-proc'), false, 'A'), assert.AssertionError);
  const control = read('control-a-proc');
  for (const row of control.events.slice(100, 107)) row.utxoHash = reused;
  verifyRenew(control, false, 'A');
  assert.throws(() => verifyControls(name => name === 'control-a-proc' ? control : read(name)), /independent/);
});
