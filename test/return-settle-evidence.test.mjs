import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyArchive, verifySettle, verifySettleTrials } from '../lab/verify-return-settle.mjs';
import { verifyArchive as verifyStaleArchive, verifyStale } from '../lab/verify-return-stale.mjs';

function read(name, version = 27) {
  const path = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { steps, supervisor: { starts }, settlement } = controller;
        mutate({ trial, controller, starts, steps, settlement, events, proofs: events.slice(70, 75) });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifySettle(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { vm, fork, name, original });
    }
  }
}

test('a new reader must see the pending return on both nodes before B mines on the winning branch', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events.splice(67, 2));
    reject(({ events }) => events[67].pending = 0);
    reject(({ events }) => events[67].inclusion.active = true);
    reject(({ events }) => events[68].walletLocked = false);
    reject(({ events }) => events[68].walletConfirmations++);
    reject(({ events }) => events[69].id = 'A');
    reject(({ events }) => events[69].connections--);
    reject(({ events }) => events[69].walletCount++);
    reject(({ events }) => events[69].event = 'mine-again');
    reject(({ events }) => events.slice(69).forEach(row => row.chainwork = events[67].chainwork));
    reject(({ events }) => events.slice(69).forEach(row => row.pending = 1));
    reject(({ events }) => events.splice(69, 0, events[16]));
    if (vm) reject(({ events }) => events[69].boot = events[68].boot);
  });
});

test('the only new payment must match the displaced signed transaction, fee and ancestry', () => {
  cases(reject => {
    reject(({ proofs }) => proofs.forEach(row => row.previous = row.replacement));
    reject(({ proofs }) => proofs.forEach(row => row.replacement = row.inclusion.hash));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.active = true));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.hash = row.tip));
    reject(({ proofs }) => proofs.forEach(row => row.branch.block106 = row.previous));
    reject(({ proofs }) => proofs.forEach(row => row.tipTransactions++));
    reject(({ proofs }) => proofs.forEach(row => row.parentTransactions++));
    reject(({ proofs }) => proofs.forEach(row => row.replacementTransactions++));
    reject(({ proofs }) => proofs.forEach(row => row.feeSats++));
    reject(({ proofs }) => proofs.forEach(row => row.confirmations++));
    reject(({ proofs }) => proofs.forEach(row => row.signedDigest = row.tip));
    reject(({ proofs, events }) => proofs.forEach(row => row.txid = events[39].credit.txid));
    reject(({ proofs, events }) => proofs.forEach(row => row.utxoHash = events[67].utxoHash));
    reject(({ proofs }) => proofs.forEach(row => row.utxoHash = '0'.repeat(64)));
  });
});

test('the miner, both wallets, both fresh replies and all shutdown observations must agree at 109', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events[70].pendingSats++);
    reject(({ events }) => events[71].walletLocked = true);
    reject(({ events }) => events[72].spendableSats--);
    reject(({ events }) => events[72].walletConfirmations = 0);
    reject(({ events }) => events[73].verified = false);
    reject(({ events }) => events[74].walletLocked = false);
    reject(({ events }) => events.splice(73, 2, events[56], events[57]));
    reject(({ events }) => events.splice(73, 2, events[74], events[73]));
    reject(({ events }) => events[75].height--);
    reject(({ events }) => events[76].daemonStopped = false);
    reject(({ events }) => events[77].tip = events[67].tip);
    if (vm) reject(({ events }) => events[73].channels.pop());
    else reject(({ events }) => events[74].channels = []);
  });
});

test('the replacement receipt binds the withheld journal to the active 109 only after sync', () => {
  cases(reject => {
    reject(({ controller }) => controller.lostReply.recovery.acknowledged = true);
    reject(({ starts }) => starts[6].mode = 'reconcile');
    reject(({ starts }) => starts[6].reads = [65, 66, 73, 74]);
    reject(({ steps }) => steps[8].reads = [67, 68, 71, 72]);
    reject(({ starts, steps }) => starts[6].exit = steps[8].exit = 77);
    reject(({ starts, steps }) => starts[6].journalSha256 = steps[8].beforeSha256 = steps[3].afterSha256);
    reject(({ steps }) => steps[8].state = 'unknown');
    reject(({ settlement }) => settlement.directorySynced = false);
    reject(({ settlement }) => settlement.sameFile = true);
    reject(({ settlement }) => settlement.acknowledged = false);
    reject(({ settlement }) => settlement.outcome = 'reused');
    reject(({ settlement }) => settlement.height = 107);
    reject(({ settlement }) => settlement.sendCalls = 1);
    reject(({ events, settlement, steps }) => {
      const { txid, signedDigest, previous } = events[73];
      const digest = journalHash({
        version: 1, state: 'confirmed', txid, signedDigest, blockHash: previous, height: 109,
      });
      settlement.journalSha256 = steps[8].afterSha256 = digest;
    });
  });
});

test('historical refusals and current receipts require their own sources and complete evidence', () => {
  cases((reject, { vm, fork, name, original }) => {
    const prior = read(name, 26);
    const copy = structuredClone(original);
    verifySettle(original, vm, fork);
    assert.deepEqual(original, copy);
    verifyStale(prior, vm, fork);
    assert.throws(() => verifySettle(prior, vm, fork), assert.AssertionError);
    assert.throws(() => verifyStale(original, vm, fork), assert.AssertionError);
    const guest = 'lab/spend-guest.mjs';
    reject(({ trial }) => trial.source_sha256[guest] = prior.source_sha256[guest]);
    reject(({ controller }) => delete controller.source_sha256['lab/payment_settle.py']);
    reject(({ controller }) => delete controller.source_sha256['lab/settle_trial.py']);
    reject(({ controller }) => delete controller.source_sha256['lab/stale_trial.py']);
  });
});

test('a custom stale replay accepts the current guest only across a consistent six-trial set', () => {
  const guest = 'lab/spend-guest.mjs';
  const current = read('control-a-proc').source_sha256[guest];
  const archived = read('fork-a-proc', 26).source_sha256[guest];
  assert.notEqual(current, archived);
  // Exercise the custom reader with copies of the previous trial shapes.
  // The original embedded archive must continue to use its pinned guest.
  function replay(name) {
    const trial = read(name, 26);
    trial.source_sha256[guest] = current;
    return trial;
  }
  verifyStaleArchive(replay);
  const mixed = name => name === 'control-a-proc' ? read(name, 26) : replay(name);
  assert.throws(() => verifyStaleArchive(mixed), /Mixed spending guests/);
});

test('settlement runs and pending controls are independent of all previous observations', () => {
  const ids = verifyArchive();
  assert.equal(ids.length, new Set(ids).size);
  assert.throws(() => verifySettleTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifySettle(trial, true, 'A'), assert.AssertionError);
  assert.throws(() => verifySettle(trial, false, 'C'), assert.AssertionError);
  const earlier = read('control-c-proc', 26).events[60].utxoHash;
  for (const proof of trial.events.slice(70, 75)) proof.utxoHash = earlier;
  verifySettle(trial, false, 'A');
  const replaced = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifySettleTrials(replaced, '-proc'), /independent/);
});
