import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyReconcile } from '../lab/verify-return-reconcile.mjs';
import {
  verifyArchive, verifyReconcileAck, verifyReconcileAckTrials,
} from '../lab/verify-return-reconcile-ack.mjs';

function read(name, version = 24) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { events, controller } = trial;
        const { lostReply, reconciliation, steps, supervisor: { starts } } = controller;
        mutate({ events, controller, lostReply, reconciliation, steps, starts });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyReconcileAck(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { original, name, vm, fork });
    }
  }
}

test('the synchronized writer dies under the exclusive lock without acknowledging', () => {
  cases(reject => {
    reject(({ lostReply }) => lostReply.checkpoint = 'after-replace-before-directory-sync');
    reject(({ lostReply }) => lostReply.stop = 'SIGTERM');
    reject(({ lostReply }) => lostReply.signal = 'SIGSTOP');
    reject(({ lostReply }) => lostReply.lockHeld = false);
    reject(({ lostReply }) => lostReply.acknowledged = true);
    reject(({ starts }) => starts[4].exit = 0);
    reject(({ steps }) => steps[6].exit = 0);
    reject(({ reconciliation }) => reconciliation.acknowledged = true);
    reject(({ reconciliation }) => reconciliation.directorySynced = false);
    reject(({ reconciliation }) => reconciliation.sameFile = true);
    reject(({ starts, steps }) => starts[4].reads = steps[6].reads = [50, 51, 58, 59]);
    reject(({ controller }) => delete controller.lostReply);
  });
});

test('the replacement reader needs fresh matching miner and locked wallet replies before shutdown', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events.splice(58, 2));
    reject(({ events }) => events.splice(58, 2, events[59], events[58]));
    reject(({ events }) => events.splice(58, 2, events[50], events[51]));
    reject(({ events }) => events.splice(60, 0, events[58]));
    reject(({ starts, steps }) => starts[5].reads = steps[7].reads = [56, 57]);
    reject(({ starts, steps }) => starts[5].reads = steps[7].reads = [58, 57]);
    reject(({ events }) => events[58].walletCount++);
    reject(({ events }) => events[58].tip = events[50].tip);
    reject(({ events }) => events[58].utxoHash = events[50].utxoHash);
    reject(({ events }) => events[58].signedDigest = events[39].credit.signedDigest);
    reject(({ events }) => events[59].txid = events[39].credit.txid);
    reject(({ events }) => events[59].walletLocked = false);
    reject(({ events }) => events[59].pendingSats++);
    reject(({ events }) => events[59].spendableSats--);
    reject(({ events }) => events[59].walletConfirmations = true);
    reject(({ events }) => events[60].pending++);
    reject(({ events }) => events[61].height--);
    reject(({ events }) => events[62].daemonStopped = false);
    if (vm) {
      reject(({ events }) => events[59].boot = events[58].boot);
      reject(({ events }) => events[58].channels.pop());
    } else {
      reject(({ events }) => events[59].channels = []);
    }
  });
});

test('recovery acknowledges the same file once without rewriting it or sending again', () => {
  cases(reject => {
    reject(({ lostReply }) => lostReply.recovery.acknowledged = false);
    reject(({ lostReply }) => lostReply.recovery.outcome = 'replaced');
    reject(({ lostReply }) => lostReply.recovery.height = 105);
    reject(({ lostReply }) => lostReply.recovery.sameFile = false);
    reject(({ lostReply }) => lostReply.recovery.sent = true);
    reject(({ starts }) => starts[5].mode = 'reconcile');
    reject(({ starts }) => starts.push(starts[5]));
    reject(({ steps }) => steps.pop());
    reject(({ steps }) => steps[7].state = 'unknown');
    reject(({ starts, steps }) => starts[5].exit = steps[7].exit = 77);
    reject(({ starts, steps }) => starts[5].journalSha256 = steps[6].beforeSha256);
    reject(({ steps }) => steps[7].afterSha256 = steps[6].beforeSha256);
    reject(({ lostReply, starts, steps, reconciliation }) => {
      // Even a consistent set of digests must match the observed block at 107.
      const old = steps[6].beforeSha256;
      lostReply.journalSha256 = starts[5].journalSha256 = reconciliation.journalSha256 = old;
      steps[6].afterSha256 = steps[7].beforeSha256 = steps[7].afterSha256 = old;
    });
  });
});

test('only the earlier archive accepts a worker without the interruption hook', () => {
  cases((reject, { original, name, vm, fork }) => {
    const prior = read(name, 23);
    const copy = structuredClone(original);
    verifyReconcileAck(original, vm, fork);
    assert.deepEqual(original, copy);
    verifyReconcile(prior, vm, fork);
    assert.throws(() => verifyReconcile(original, vm, fork), assert.AssertionError);
    assert.throws(() => verifyReconcileAck(prior, vm, fork), assert.AssertionError);
    const worker = 'lab/payment_reconcile.py';
    reject(({ controller }) => controller.source_sha256[worker] = prior.controller.source_sha256[worker]);
    for (const path of [worker, 'lab/reconcile_ack_trial.py', 'lab/payment_reconcile_ack.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
    }
    prior.controller.source_sha256[worker] = '0'.repeat(64);
    assert.throws(() => verifyReconcile(prior, vm, fork), assert.AssertionError);
  });
});

test('recovery observations must be independent across both forks, topologies and past releases', () => {
  const ids = verifyArchive();
  assert.equal(new Set(ids).size, ids.length);
  assert.throws(() => verifyReconcileAckTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyReconcileAck(trial, true, 'A'), assert.AssertionError);
  assert.throws(() => verifyReconcileAck(trial, false, 'C'), assert.AssertionError);
  const stale = read('fork-c-vm', 23).events[54].utxoHash;
  for (const row of trial.events.slice(53, 60)) row.utxoHash = stale;
  verifyReconcileAck(trial, false, 'A');
  const modified = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyReconcileAckTrials(modified, '-proc'), /independent/);
});
