import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyReconcileAck } from '../lab/verify-return-reconcile-ack.mjs';
import { verifyAdvanced, verifyAdvancedTrials, verifyArchive } from '../lab/verify-return-advanced.mjs';

function read(name, version = 25) {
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
        mutate({ trial, controller, events, rows: events.slice(59, 64), lostReply, reconciliation, steps, starts });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyAdvanced(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('the private miner extends 107 once and all three nodes halt at the new tip', () => {
  cases(reject => {
    reject(({ events }) => events.splice(58, 1));
    reject(({ events }) => events[58].event = 'mine-again');
    reject(({ events }) => events[58].id = 'A');
    reject(({ events }) => events[58].walletCount++);
    reject(({ events }) => events[58].connections--);
    reject(({ events }) => events.slice(58).forEach(row => row.chainwork = events[52].chainwork));
    reject(({ events }) => events.slice(58).forEach(row => row.tip = events[52].tip));
    reject(({ events }) => events.slice(58).forEach(row => row.tip = '0'.repeat(64)));
    reject(({ events, rows }) => rows.forEach(row => row.utxoHash = events[54].utxoHash));
    reject(({ events, rows }) => rows.forEach(row => row.utxoHash = events[58].tip));
    reject(({ events }) => events[64].height--);
    reject(({ events }) => events[65].tip = events[52].tip);
    reject(({ events }) => events[66].daemonStopped = false);
  });
});

test('unanimous observations must identify the active inclusion block and a coinbase-only child', () => {
  cases(reject => {
    reject(({ rows }) => rows.forEach(row => row.previous = row.branch.block106));
    reject(({ rows }) => rows.forEach(row => row.inclusion.previous = row.branch.orphan));
    reject(({ rows }) => rows.forEach(row => row.inclusion.hash = row.tip));
    reject(({ rows }) => rows.forEach(row => row.inclusion.height++));
    reject(({ rows }) => rows.forEach(row => row.inclusion.active = false));
    reject(({ rows }) => rows.forEach(row => row.confirmations--));
    reject(({ rows }) => rows.forEach(row => row.tipTransactions++));
    reject(({ rows }) => rows.forEach(row => row.pending++));
    reject(({ rows, events }) => rows.forEach(row => row.txid = events[39].credit.txid));
    reject(({ rows }) => rows.forEach(row => row.signedDigest = row.tip));
    reject(({ rows }) => rows.forEach(row => row.branch.orphanConfirmations = 0));
  });
});

test('the two fresh replies preserve the miner, wallet and network identities of the three audits', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events.splice(62, 2, events[56], events[57]));
    reject(({ events }) => events.splice(62, 2, events[63], events[62]));
    reject(({ events }) => events[59].walletConfirmations--);
    reject(({ events }) => events[60].walletConfirmations = 2);
    reject(({ events }) => events[61].pendingSats++);
    reject(({ events }) => events[62].utxoHash = events[54].utxoHash);
    reject(({ events }) => events[62].verified = false);
    reject(({ events }) => events[63].walletLocked = false);
    reject(({ events }) => events[63].spendableSats--);
    reject(({ starts }) => starts[5].reads = [56, 57]);
    reject(({ steps }) => steps[7].reads = [60, 61]);
    if (vm) {
      reject(({ events }) => events[62].boot = events[63].boot);
      reject(({ events }) => events[63].channels.pop());
    } else {
      reject(({ events }) => events[63].channels = []);
    }
  });
});

test('recovery acknowledges block 107 without rewriting its journal to the new tip', () => {
  cases(reject => {
    reject(({ starts }) => starts[5].mode = 'recover-confirmed');
    reject(({ steps }) => steps[6].exit = 0);
    reject(({ lostReply }) => lostReply.lockHeld = false);
    reject(({ lostReply }) => lostReply.recovery.confirmations = 1);
    reject(({ lostReply }) => lostReply.recovery.height = 108);
    reject(({ lostReply }) => lostReply.recovery.tipHeight = 107);
    reject(({ lostReply }) => lostReply.recovery.sameFile = false);
    reject(({ lostReply }) => lostReply.recovery.sent = true);
    reject(({ events, lostReply, reconciliation, steps, starts }) => {
      const { txid, signedDigest, tip } = events[62];
      const digest = journalHash({ txid, signedDigest, version: 1, state: 'confirmed', height: 108, blockHash: tip });
      reconciliation.journalSha256 = lostReply.journalSha256 = starts[5].journalSha256 = digest;
      steps[6].afterSha256 = steps[7].beforeSha256 = steps[7].afterSha256 = digest;
    });
  });
});

test('the extended receipt pins its live guest and both new scripts without changing earlier evidence', () => {
  cases((reject, { name, original, vm, fork }) => {
    const prior = read(name, 24);
    const copy = structuredClone(original);
    verifyAdvanced(original, vm, fork);
    assert.deepEqual(original, copy);
    verifyReconcileAck(prior, vm, fork);
    assert.throws(() => verifyAdvanced(prior, vm, fork), assert.AssertionError);
    assert.throws(() => verifyReconcileAck(original, vm, fork), assert.AssertionError);
    const guest = 'lab/spend-guest.mjs';
    reject(({ trial }) => trial.source_sha256[guest] = prior.source_sha256[guest]);
    for (const path of ['lab/advanced_trial.py', 'lab/payment_advanced.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
    }
  });
});

test('same-height controls require fresh reports from the same guest as the extended trials', () => {
  const control = 'control-a-proc';
  const replace = trial => () => verifyArchive(name => name === control ? trial : read(name));
  assert.throws(replace(read('fork-a-proc', 24)), /spend-guest/);
  const stale = read('fork-a-proc', 24);
  stale.source_sha256 = read(control).source_sha256;
  assert.throws(replace(stale), /independent/);
  assert.throws(replace(read('fork-a-proc')), assert.AssertionError);
});

test('new tips and UTXO observations are independent across forks, topologies and earlier receipts', () => {
  const ids = verifyArchive();
  assert.equal(new Set(ids).size, ids.length);
  assert.throws(() => verifyAdvancedTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyAdvanced(trial, true, 'A'), assert.AssertionError);
  assert.throws(() => verifyAdvanced(trial, false, 'C'), assert.AssertionError);
  const stale = read('fork-c-vm', 24).events[54].utxoHash;
  for (const row of trial.events.slice(59, 64)) row.utxoHash = stale;
  verifyAdvanced(trial, false, 'A');
  const modified = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyAdvancedTrials(modified, '-proc'), /independent/);
});
