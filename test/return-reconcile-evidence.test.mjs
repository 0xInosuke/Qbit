import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyDisplaced } from '../lab/verify-return-displaced.mjs';
import { verifyArchive, verifyReconcile, verifyReconcileTrials } from '../lab/verify-return-reconcile.mjs';

function read(name, version = 23) {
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
        const { steps, supervisor: { starts }, reconciliation } = controller;
        mutate({ trial, events, controller, steps, starts, reconciliation });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyReconcile(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { original, name, vm, fork });
    }
  }
}

test('a new reader must check both nodes before and after B mines the original return', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events[50].pending = 0);
    reject(({ events }) => events[51].walletLocked = false);
    reject(({ events }) => events[52].id = 'A');
    reject(({ events }) => events[52].walletCount++);
    reject(({ events }) => events[52].connections--);
    reject(({ events }) => events[52].event = 'remine');
    reject(({ events }) => events[56].utxoHash = events[50].utxoHash);
    reject(({ events }) => events[57].id = events[43].id);
    reject(({ events }) => events.splice(50, 2));
    reject(({ events }) => events.splice(56, 2, events[50], events[51]));
    reject(({ events }) => events.splice(52, 0, events[16]));
    reject(({ events }) => events[58].height = 106);
    reject(({ events }) => events[59].pending = 1);
    reject(({ events }) => events[60].daemonStopped = false);
    reject(({ steps, starts }) => steps[6].reads = starts[4].reads = [48, 49, 56, 57]);
    reject(({ steps, starts }) => steps[6].reads = starts[4].reads = [50, 51, 54, 55]);
    if (vm) {
      reject(({ events }) => events[52].channels.pop());
      reject(({ events }) => events[57].boot = events[56].boot);
    } else {
      reject(({ events }) => events[52].channels = []);
    }
  });
});

test('unanimous replies still need the correct signed payment, parent, work and wallet balances', () => {
  cases(reject => {
    function rewrite(mutate) {
      reject(({ events }) => {
        for (const row of events.slice(53, 58)) mutate(row, events[39]);
      });
    }
    rewrite((row, old) => row.txid = old.credit.txid);
    rewrite((row, old) => row.signedDigest = old.credit.signedDigest);
    rewrite((row, old) => row.previous = old.tip);
    rewrite(row => row.branch.orphanConfirmations = 1);
    rewrite(row => row.utxoHash = '0'.repeat(64));
    rewrite(row => row.confirmations = true);
    rewrite(row => row.verified = false);
    rewrite(row => { if (row.id === 'A') row.spendableSats -= 250_000_000; });
    rewrite(row => { if (row.id === 'C') row.spendableSats += 2_910; });
    rewrite(row => { if (row.walletLocked) row.pendingSats = 1; });
    rewrite(row => { if (row.walletLocked) row.walletConfirmations = 0; });
    reject(({ events }) => {
      for (const row of events.slice(52)) row.chainwork = events[50].chainwork;
    });
    reject(({ events }) => {
      for (const row of events.slice(53, 58)) row.utxoHash = events[50].utxoHash;
    });
  });
});

test('the synchronized replacement binds the existing file and the new block independently', () => {
  cases(reject => {
    reject(({ reconciliation }) => reconciliation.directorySynced = false);
    reject(({ reconciliation }) => reconciliation.sameFile = true);
    reject(({ reconciliation }) => reconciliation.acknowledged = false);
    reject(({ reconciliation }) => reconciliation.height = 105);
    reject(({ reconciliation }) => reconciliation.outcome = 'reused');
    reject(({ reconciliation }) => reconciliation.sent = true);
    reject(({ controller }) => delete controller.reconciliation);
    reject(({ controller }) => controller.displaced.acknowledged[0] = true);
    reject(({ starts, steps }) => starts[4].journalSha256 = steps[6].beforeSha256 = steps[0].beforeSha256);
    reject(({ starts, steps }) => starts[4].exit = steps[6].exit = 77);
    reject(({ starts }) => starts[4].mode = 'check-active');
    reject(({ steps }) => steps[6].state = 'unknown');
    reject(({ steps, reconciliation }) => reconciliation.journalSha256 = steps[6].afterSha256 = steps[5].afterSha256);
    reject(({ controller, events, steps, reconciliation }) => {
      const stale = { ...controller.before, state: 'confirmed', height: 107, blockHash: events[39].tip };
      reconciliation.journalSha256 = steps[6].afterSha256 = journalHash(stale);
    });
  });
});

test('reconciliation pins the extended guest and both new controller scripts without changing evidence', () => {
  cases((reject, { original, name, vm, fork }) => {
    const prior = read(name, 22);
    const copy = structuredClone(original);
    verifyReconcile(original, vm, fork);
    assert.deepEqual(original, copy);
    verifyDisplaced(prior, vm, fork);
    assert.throws(() => verifyReconcile(prior, vm, fork), assert.AssertionError);
    assert.throws(() => verifyDisplaced(original, vm, fork), assert.AssertionError);
    reject(({ trial }) => trial.source_sha256 = prior.source_sha256);
    reject(({ trial }) => trial.source_sha256['lab/spend.py'] = read(name, 21).source_sha256['lab/spend.py']);
    for (const path of ['lab/reconcile_trial.py', 'lab/payment_reconcile.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
    }
  });
});

test('new observations must be independent across forks, topologies and displacement trials', () => {
  const ids = verifyArchive();
  assert.equal(new Set(ids).size, ids.length);
  assert.throws(() => verifyReconcileTrials(read, '-other'), assert.AssertionError);
  const original = read('fork-a-proc');
  assert.throws(() => verifyReconcile(original, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyReconcile(original, true, 'A'), assert.AssertionError);
  for (const donor of [read('fork-c-proc').events[54], read('fork-a-vm', 22).events[48]]) {
    const reused = structuredClone(original);
    for (const row of reused.events.slice(53, 58)) row.utxoHash = donor.utxoHash;
    verifyReconcile(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyReconcileTrials(modified, '-proc'), /independent/);
  }
});
