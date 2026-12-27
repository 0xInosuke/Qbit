import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyAdvanced } from '../lab/verify-return-advanced.mjs';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyArchive, verifyStale, verifyStaleTrials } from '../lab/verify-return-stale.mjs';

function read(name, version = 26) {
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
        const { events, controller } = trial;
        const { lostReply, steps, supervisor: { starts } } = controller;
        const proofs = [events[60], ...events.slice(62, 67)];
        mutate({ trial, events, proofs, controller, recovery: lostReply.recovery, starts, steps });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyStale(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { original, name, vm, fork });
    }
  }
}

test('the wallet alone replaces 107 while B keeps one peer and the synced record stays intact', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events.splice(58, 1));
    reject(({ events }) => events[58].networkactive = true);
    reject(({ events }) => events[59].connections++);
    reject(({ events }) => events[59].tip = events[60].tip);
    reject(({ events }) => events[60].id = 'B');
    reject(({ events }) => events[60].connections++);
    reject(({ events }) => events[60].walletLocked = false);
    reject(({ events }) => events[61].pending = 0);
    reject(({ events }) => events[61].networkactive = false);
    reject(({ events }) => events.slice(60).forEach(row => row.chainwork = events[52].chainwork));
    if (vm) {
      reject(({ events }) => events[59].channels.push('10.17.17.2'));
      reject(({ events }) => events[60].boot = events[59].boot);
    }
  });
});

test('even unanimous proofs must identify the displaced payment and two new coinbase-only blocks', () => {
  cases(reject => {
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.active = true));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.hash = row.previous));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.previous = row.branch.block105));
    reject(({ proofs }) => proofs.forEach(row => row.inclusion.height++));
    reject(({ proofs }) => proofs.forEach(row => row.previous = row.inclusion.hash));
    reject(({ proofs }) => proofs.forEach(row => row.previous = row.tip));
    reject(({ proofs }) => proofs.forEach(row => row.previous = '0'.repeat(64)));
    reject(({ proofs }) => proofs.forEach(row => row.replacementTransactions++));
    reject(({ proofs }) => proofs.forEach(row => row.tipTransactions++));
    reject(({ proofs }) => proofs.forEach(row => row.confirmations = 2));
    reject(({ proofs }) => proofs.forEach(row => row.signedDigest = row.tip));
    reject(({ proofs, events }) => proofs.forEach(row => row.txid = events[39].credit.txid));
    reject(({ proofs, events }) => proofs.forEach(row => row.utxoHash = events[54].utxoHash));
    reject(({ events }) => events.slice(60).forEach(row => row.pending = 0));
  });
});

test('three audits and two fresh reads must report the same pending return and wallet balances', () => {
  cases((reject, { vm }) => {
    reject(({ events }) => events.splice(65, 2, events[56], events[57]));
    reject(({ events }) => events.splice(65, 2, events[66], events[65]));
    reject(({ events }) => events[62].pendingSats--);
    reject(({ events }) => events[63].walletCount++);
    reject(({ events }) => events[64].walletConfirmations++);
    reject(({ events }) => events[65].inclusion.active = true);
    reject(({ events }) => events[65].verified = false);
    reject(({ events }) => events[66].pendingSats = 0);
    reject(({ events }) => events[66].walletLocked = false);
    reject(({ proofs }) => proofs.filter(row => row.id !== 'B').forEach(row => {
      row.spendableSats += row.pendingSats;
      row.pendingSats = 0;
    }));
    if (vm) reject(({ events }) => events[66].boot = events[65].boot);
    else reject(({ events }) => events[66].channels = []);
    reject(({ events }) => events[67].pending = 0);
    reject(({ events }) => events[68].daemonStopped = false);
    reject(({ events }) => events[69].tip = events[52].tip);
  });
});

test('the receipt reader refuses the inactive block without a second submission or a journal change', () => {
  cases(reject => {
    reject(({ starts }) => starts[5].mode = 'recover-confirmed');
    reject(({ starts }) => starts[5].reads = [56, 57]);
    reject(({ steps }) => steps[7].reads = [63, 64]);
    reject(({ starts, steps }) => starts[5].exit = steps[7].exit = 0);
    reject(({ steps }) => steps[7].state = 'unknown');
    reject(({ controller }) => controller.reconciliation.directorySynced = false);
    reject(({ controller }) => controller.lostReply.lockHeld = false);
    reject(({ recovery }) => recovery.sameFile = false);
    reject(({ recovery }) => recovery.acknowledged = true);
    reject(({ recovery }) => recovery.sent = true);
    reject(({ recovery }) => recovery.outcome = 'reused');
    reject(({ recovery }) => recovery.confirmations = 2);
    reject(({ recovery }) => recovery.pending = false);
    reject(({ recovery }) => recovery.height = 108);
    reject(({ recovery }) => recovery.tipHeight = 107);
    reject(({ events, controller, steps, starts }) => {
      const { txid, signedDigest, previous } = events[65];
      const digest = journalHash({ version: 1, state: 'confirmed', txid, signedDigest, height: 107, blockHash: previous });
      controller.reconciliation.journalSha256 = controller.lostReply.journalSha256 = starts[5].journalSha256 = digest;
      steps[6].afterSha256 = steps[7].beforeSha256 = steps[7].afterSha256 = digest;
    });
  });
});

test('both outcomes require the correct guest, driver and reader for their version', () => {
  cases((reject, { original, name, vm, fork }) => {
    const prior = read(name, 25);
    const copy = structuredClone(original);
    verifyStale(original, vm, fork);
    assert.deepEqual(original, copy);
    verifyAdvanced(prior, vm, fork);
    assert.throws(() => verifyAdvanced(original, vm, fork), assert.AssertionError);
    assert.throws(() => verifyStale(prior, vm, fork), assert.AssertionError);
    const guest = 'lab/spend-guest.mjs';
    reject(({ trial }) => trial.source_sha256[guest] = prior.source_sha256[guest]);
    reject(({ controller }) => delete controller.source_sha256['lab/stale_trial.py']);
    for (const path of ['lab/advanced_trial.py', 'lab/payment_advanced.py']) {
      reject(({ controller }) => controller.source_sha256[path] = prior.controller.source_sha256[path]);
      const mixed = structuredClone(prior);
      mixed.controller.source_sha256[path] = original.controller.source_sha256[path];
      assert.throws(() => verifyAdvanced(mixed, vm, fork), assert.AssertionError);
    }
  });
});

test('the replacement branch is independent of every earlier trial and both active controls', () => {
  const ids = verifyArchive();
  assert.equal(ids.length, new Set(ids).size);
  assert.throws(() => verifyStaleTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyStale(trial, true, 'A'), assert.AssertionError);
  assert.throws(() => verifyStale(trial, false, 'C'), assert.AssertionError);
  const replaced = name => name === 'fork-a-proc' ? trial : read(name);
  const earlier = read('fork-c-vm', 25).events[60].utxoHash;
  for (const row of [trial.events[60], ...trial.events.slice(62, 67)]) row.previous = earlier;
  verifyStale(trial, false, 'A');
  assert.throws(() => verifyStaleTrials(replaced, '-proc'), /independent/);
});
