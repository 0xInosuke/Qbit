import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyCold } from '../lab/verify-return-cold.mjs';
import { verifyArchive, verifyDisplaced, verifyDisplacedTrials } from '../lab/verify-return-displaced.mjs';

function read(name, version = 22) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      const original = read(name);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { displaced, race, steps, supervisor: { starts } } = controller;
        mutate({ trial, controller, events, displaced, race, steps, starts });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyDisplaced(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { original, name, vm, fork });
    }
  }
}

test('a displaced return requires a private fork, three matching audits and a fresh reader pair', () => {
  checkTrials((reject, { vm }) => {
    reject(({ events }) => events[41].networkactive = true);
    reject(({ events }) => events[42].connections = 2);
    reject(({ events }) => events[43].connections = 1);
    reject(({ events }) => events[44].tip = events[41].tip);
    reject(({ events }) => events[46].walletCount++);
    reject(({ events }) => events[47].walletConfirmations = 1);
    reject(({ events }) => events[48].verified = false);
    reject(({ events }) => events[49].walletLocked = false);
    reject(({ events }) => events.splice(48, 2));
    reject(({ events }) => events.splice(48, 2, events[39], events[40]));
    reject(({ events }) => events[49].id = events[43].id);
    reject(({ events }) => events[50].pending = 0);
    reject(({ events }) => events[51].height = 105);
    reject(({ events }) => events[52].daemonStopped = false);
    reject(({ events }) => events.push(events[52]));
    if (vm) {
      reject(({ events }) => events[43].channels = events[44].channels);
      reject(({ events }) => events[48].boot = events[49].boot);
    } else {
      reject(({ events }) => events[49].channels = []);
    }
  });
});

test('the replacement proof binds both tips, the common ancestor and the original signed return', () => {
  checkTrials(reject => {
    function changeAll(mutate) {
      reject(({ events }) => {
        for (const index of [43, 45, 46, 47, 48, 49]) mutate(events[index], events[39]);
      });
    }
    changeAll((row, miner) => row.branch.orphan = miner.branch.orphan);
    changeAll((row, miner) => row.branch.block104 = miner.branch.block103);
    changeAll((row, miner) => row.branch.block105 = miner.tip);
    changeAll(row => row.branch.block105 = row.tip);
    changeAll(row => row.branch.block106 = row.branch.block105);
    changeAll(row => row.branch.orphanConfirmations = 0);
    changeAll((row, miner) => row.txid = miner.credit.txid);
    changeAll((row, miner) => row.signedDigest = miner.credit.signedDigest);
    changeAll((row, miner) => row.utxoHash = miner.utxoHash);
    changeAll(row => row.utxoHash = '0'.repeat(64));
    changeAll(row => row.pending = true);
    changeAll(row => row.confirmations = 1);
    changeAll(row => row.chainwork = 'd4'.padStart(64, '0'));
    reject(({ events }) => events[48].utxoHash = events[39].utxoHash);
    reject(({ events }) => events[49].branch.extra = true);
  });
});

test('neither interrupted worker nor the restarted reader may authorize the prior block', () => {
  checkTrials((reject, { original, vm, fork }) => {
    const alternate = structuredClone(original);
    const ids = verifyDisplaced(original, vm, fork);
    assert.deepEqual(original, alternate);
    const { race, displaced } = alternate.controller;
    race.outcomes.reverse();
    [displaced.writer, displaced.peer] = [displaced.peer, displaced.writer];
    assert.deepEqual(verifyDisplaced(alternate, vm, fork), ids);
    reject(({ controller }) => controller.coldRestart = {});
    reject(({ displaced }) => displaced.outcome = 'reused');
    reject(({ displaced }) => displaced.directorySynced = true);
    reject(({ displaced }) => displaced.sameFile = false);
    reject(({ displaced }) => displaced.acknowledged[1] = true);
    reject(({ race }) => race.outcomes.reverse());
    reject(({ starts }) => starts[1].exit = 0);
    reject(({ steps }) => steps[4].exit = 0);
    reject(({ steps, starts }) => starts[3].reads = steps[5].reads = [46, 47]);
    reject(({ starts }) => starts[3].mode = 'confirm-only');
    reject(({ steps, starts }) => steps[5].exit = starts[3].exit = 0);
    reject(({ steps }) => steps[5].afterSha256 = steps[0].beforeSha256);
    reject(({ steps }) => steps[5].state = 'pending');
    reject(({ displaced, race, starts, steps }) => {
      const wrong = 'f'.repeat(64);
      displaced.journalSha256 = race.journalSha256 = starts[3].journalSha256 = wrong;
      steps[3].afterSha256 = steps[4].afterSha256 = steps[5].beforeSha256 = steps[5].afterSha256 = wrong;
    });
  });
});

test('the second fork requires both current scripts while the first still replays as an archival pair', () => {
  checkTrials((reject, { original, name, vm, fork }) => {
    const cold = read(name, 21);
    verifyCold(cold, vm, fork);
    assert.throws(() => verifyDisplaced(cold, vm, fork), assert.AssertionError);
    assert.throws(() => verifyCold(original, vm, fork), assert.AssertionError);
    reject(({ trial }) => trial.source_sha256 = cold.source_sha256);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs']) {
      reject(({ trial }) => trial.source_sha256[path] = cold.source_sha256[path]);
      const mixed = structuredClone(cold);
      mixed.source_sha256[path] = original.source_sha256[path];
      assert.throws(() => verifyCold(mixed, vm, fork), assert.AssertionError);
    }
    for (const path of ['lab/displaced_trial.py', 'lab/payment_displaced.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
    }
  });
});

test('the second fork uses fresh identities across both roles, topologies and earlier cold restarts', () => {
  assert.deepEqual(verifyArchive(), [...verifyDisplacedTrials(read, '-proc'), ...verifyDisplacedTrials(read, '-vm')]);
  assert.throws(() => verifyDisplacedTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyDisplaced(trial, true, 'A'), assert.AssertionError);
  assert.throws(() => verifyDisplaced(trial, false, 'C'), assert.AssertionError);
  for (const donor of [read('fork-c-vm').events[43], read('fork-a-proc', 21).events[39]]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(trial.events[43].utxoHash, donor.utxoHash));
    verifyDisplaced(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyDisplacedTrials(modified), /independent/);
  }
});
