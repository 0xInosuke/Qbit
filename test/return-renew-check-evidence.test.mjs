import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { archivedReplyIds, verifyReply } from '../lab/verify-return-renew-reply.mjs';
import {
  verifyArchive, verifyCheck, verifyCheckTrials, verifyControls,
} from '../lab/verify-return-renew-check.mjs';

function read(name, version = 33) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(change) {
        const trial = structuredClone(original);
        const { events, controller } = trial;
        const { steps, supervisor: { starts }, renewal, renewalLoss: loss, retry } = controller;
        change({ trial, events, controller, steps, starts, renewal, loss, retry });
        assert.notDeepEqual(trial, original, String(change));
        assert.throws(() => verifyCheck(trial, vm, fork), assert.AssertionError, String(change));
      }
      check(reject, { vm, fork, original });
    }
  }
}

test('the fork follows the writer stop and precedes both fresh reads', () => {
  cases(reject => {
    reject(({ renewal }) => renewal.acknowledged = true);
    reject(({ renewal }) => renewal.directorySynced = false);
    reject(({ loss }) => loss.checkpoint = 'after-replace-before-directory-sync');
    reject(({ loss }) => loss.lockHeld = false);
    reject(({ loss }) => loss.acknowledged = true);
    reject(({ starts, steps }) => starts[8].exit = steps[10].exit = 0);
    reject(({ starts, steps }) => starts[8].reads = steps[10].reads = [97, 98, 101, 102]);
    reject(({ starts }) => starts[9].mode = 'recover-renewal');
    reject(({ starts, steps }) => starts[9].reads = steps[11].reads = [103, 104]);
    reject(({ starts, steps }) => starts[9].reads = steps[11].reads = [112]);
    reject(({ starts, steps }) => starts[9].exit = steps[11].exit = 0);
    reject(({ events }) => events[97].pending = 0);
    reject(({ events }) => events[98].walletLocked = false);
    reject(({ events }) => events[103].tip = events[69].tip);
    reject(({ events }) => events[104].confirmations = 0);
  });
});

test('refusal leaves the original journal untouched and cannot authorize another payment', () => {
  cases(reject => {
    reject(({ retry }) => retry.acknowledged = true);
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.directorySynced = true);
    reject(({ retry }) => retry.outcome = 'reused');
    reject(({ retry }) => retry.sendCalls = 1);
    reject(({ retry }) => retry.height = 112);
    reject(({ retry }) => retry.tipHeight = 111);
    reject(({ retry }) => retry.confirmations = 1);
    reject(({ retry }) => retry.pending = false);
    reject(({ steps }) => steps[11].afterSha256 = steps[10].beforeSha256);
    reject(({ steps }) => steps[11].state = 'pending');
    reject(({ events, steps, starts, renewal, retry, loss }) => {
      const { txid, signedDigest } = events[101];
      // Even unanimous claims cannot move the saved journal onto the empty sibling.
      const wrong = journalHash({
        version: 1, state: 'confirmed', txid, signedDigest, height: 111, blockHash: events[107].previous,
      });
      renewal.journalSha256 = retry.journalSha256 = loss.journalSha256 = wrong;
      starts[9].journalSha256 = steps[10].afterSha256 = steps[11].beforeSha256 = steps[11].afterSha256 = wrong;
    });
  });
});

test('only one isolated wallet can create the higher-work branch that displaces 111', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events[105].networkactive = true);
    reject(({ events }) => events[106].connections = 2);
    reject(({ events }) => events[107].connections = 1);
    reject(({ events }) => events[107].chainwork = events[99].chainwork);
    reject(({ events }) => events[108].tip = events[99].tip);
    if (vm) {
      reject(({ events }) => events[106].channels = events[101].channels);
      reject(({ events }) => events[107].boot = events[101].boot);
    }
    for (const field of ['previous', 'tip', 'utxoHash']) {
      reject(({ events }) => {
        for (const row of events.slice(107)) if (field in row) row[field] = events[99].tip;
      });
    }
  });
});

test('the unchanged payment must name the exact inactive block and its parent on every node', () => {
  cases(reject => {
    for (const change of [
      row => row.inclusion.active = true,
      row => row.inclusion.hash = row.orphan109,
      row => row.inclusion.previous = row.previous,
      row => row.block109 = row.orphan109,
      row => row.orphan107 = row.block107,
      row => row.tipTransactions++,
      row => row.replacementTransactions++,
      row => row.signedDigest = row.txid,
      row => row.pending = 0,
      row => row.confirmations = 1,
      row => row.verified = false,
    ]) {
      reject(({ events }) => {
        for (const row of events.slice(107, 117)) if (row.inclusion) change(row);
      });
    }
    reject(({ events }) => events[112] = events[103]);
    reject(({ events }) => events[113] = events[104]);
    reject(({ events }) => events[113].walletLocked = false);
  });
});

test('payment history keeps one pending debit and one fee after the receipt is withheld', () => {
  cases(reject => {
    reject(({ events }) => events[109].spendableSats = events[100].spendableSats);
    reject(({ events }) => events[110].walletCount = 1);
    reject(({ events }) => events[111].walletConfirmations = 1);
    reject(({ events }) => events[111].pendingSats = 0);
    reject(({ events }) => delete events[116].debit);
    for (const field of ['sends', 'debitSats', 'changeSats', 'feeSats', 'confirmations']) {
      reject(({ events }) => {
        for (const row of events.slice(107, 117)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => {
      for (const row of events.slice(107, 117)) if (row.debit) row.debit.blockHash = events[99].tip;
    });
  });
});

test('the final audit and actual shutdown must agree on the branch at 112', () => {
  cases((reject, { vm }) => {
    reject(({ loss }) => loss.audit = [109, 110, 111]);
    reject(({ events }) => events.splice(114, 3));
    reject(({ events }) => events[114].pendingSats = 0);
    reject(({ events }) => events[115].utxoHash = events[101].utxoHash);
    reject(({ events }) => events[116].networkactive = false);
    reject(({ events }) => events[117].pending = 0);
    reject(({ events }) => events[118].height = 111);
    reject(({ events }) => events[119].tip = events[99].tip);
    reject(({ events }) => events[119].daemonStopped = false);
    if (vm) reject(({ events }) => events[117].boot = events[118].boot);
  });
});

test('a prior guest or worker cannot attest to a fork or its unchanged control', () => {
  const guest = 'lab/spend-guest.mjs';
  const previous = read('fork-a-proc', 32).source_sha256[guest];
  cases(reject => {
    reject(({ trial }) => trial.source_sha256[guest] = previous);
    for (const path of [
      'lab/renew_check_trial.py', 'lab/payment_renew_check.py', 'lab/renew_reply_trial.py',
      'lab/payment_renew_reply.py', 'lab/renew_trial.py', 'lab/payment_renew.py',
    ]) reject(({ controller }) => delete controller.source_sha256[path]);
  });
  for (const change of [
    trial => trial.source_sha256[guest] = previous,
    trial => delete trial.controller.source_sha256['lab/payment_renew_check.py'],
    trial => trial.controller.supervisor.starts[9].mode = 'recover-renewal',
    trial => trial.controller.retry.acknowledged = false,
    trial => trial.events[109].debit.sends++,
  ]) {
    assert.throws(() => verifyControls(name => {
      const trial = read(name);
      change(trial);
      return trial;
    }), assert.AssertionError);
  }
});

test('the two outcomes, roles and topologies remain distinct and replay preserves the input', () => {
  cases((reject, { original, vm, fork }) => {
    const before = structuredClone(original);
    verifyCheck(original, vm, fork);
    assert.deepEqual(original, before);
    assert.throws(() => verifyCheck(original, !vm, fork), assert.AssertionError);
    assert.throws(() => verifyCheck(original, vm, fork === 'A' ? 'C' : 'A'), assert.AssertionError);
    assert.throws(() => verifyReply(original, vm, fork), assert.AssertionError);
    reject(({ events }) => events[90].sendCalls = 2);
  });
  assert.throws(() => verifyCheck(read('control-a-proc'), false, 'A'), assert.AssertionError);
  assert.throws(() => verifyControls(name => read(name.replace('control-', 'fork-'))), assert.AssertionError);
  assert.throws(() => verifyCheckTrials(read, '-unknown'), assert.AssertionError);
});

test('new branch IDs cannot repeat the archived journals or the current controls', () => {
  const ids = verifyArchive();
  const prior = archivedReplyIds();
  assert.equal(new Set([...ids, ...prior]).size, ids.length + prior.length);
  const trial = read('fork-a-proc');
  const repeat = name => name === 'fork-a-proc' ? trial : read(name);
  for (const [source, verify] of [
    [read('fork-c-vm', 32), () => verifyCheckTrials(repeat, '-proc')],
    [read('control-c-proc'), () => verifyArchive(repeat)],
  ]) {
    for (const row of trial.events.slice(107, 117)) if (row.inclusion) row.utxoHash = source.events[101].utxoHash;
    verifyCheck(trial, false, 'A');
    assert.throws(verify, /independent/);
  }
});
