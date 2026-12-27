import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { archivedPoolIds, verifyPool } from '../lab/verify-return-pool.mjs';
import { verifyArchive, verifyControls, verifyRenew, verifyRenewTrials } from '../lab/verify-return-renew.mjs';

function read(name, version = 31) {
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
        const { steps, supervisor: { starts }, renewal, retry } = controller;
        change({ events, controller, steps, starts, renewal, retry });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyRenew(trial, vm, fork), assert.AssertionError, String(change));
      }
      check(reject, { vm, fork, original });
    }
  }
}

test('renewal needs a new miner and wallet read after the return reaches the restarted miner', () => {
  cases((reject, { fork, vm }) => {
    reject(({ events }) => events.splice(97, 2));
    reject(({ events }) => events[97] = events[89]);
    reject(({ events }) => events[97].utxoHash = events[71].utxoHash);
    reject(({ events }) => events[98] = events[fork === 'A' ? 94 : 96]);
    reject(({ events }) => events[98].walletLocked = false);
    reject(({ events }) => events[98].pendingSats++);
    reject(({ events }) => events[97].inclusion.active = events[98].inclusion.active = true);
    reject(({ starts, steps }) => starts[8].reads = steps[10].reads = [82, 83, 103, 104]);
    if (vm) reject(({ events }) => events[97].boot = events[98].boot);
  });
});

test('the publication and retry must each read the active confirmation from the same two peers', () => {
  cases((reject, { vm, fork }) => {
    for (const index of [103, 105]) {
      reject(({ events }) => events[index].previous = events[69].tip);
      reject(({ events }) => events[index].inclusion.hash = events[52].tip);
      reject(({ events }) => events[index].signedDigest = events[39].credit.signedDigest);
      reject(({ events }) => events[index].utxoHash = events[95].utxoHash);
      reject(({ events }) => events[index + 1] = events[fork === 'A' ? 100 : 102]);
      reject(({ events }) => events[index + 1].walletConfirmations = 0);
      reject(({ events }) => events[index + 1].spendableSats -= 2_910);
      if (vm) reject(({ events }) => events[index + 1].channels = []);
      if (fork === 'A') reject(({ events }) => events[index + 1].debit.sends = 2);
    }
    reject(({ starts, steps }) => starts[8].reads = steps[10].reads = [97, 98, 105, 106]);
    reject(({ starts, steps }) => starts[9].reads = steps[11].reads = [103, 104]);
  });
});

test('each successful worker must start from the exact preceding journal and exit cleanly', () => {
  cases(reject => {
    reject(({ controller }) => controller.resume.acknowledged = true);
    reject(({ controller }) => controller.settlement.directorySynced = true);
    reject(({ starts }) => starts.splice(9, 1));
    reject(({ steps }) => steps.push(structuredClone(steps[11])));
    for (const index of [8, 9]) {
      reject(({ starts }) => starts[index].mode = 'resume');
      reject(({ starts, steps }) => starts[index].exit = steps[index + 2].exit = 77);
      reject(({ steps }) => steps[index + 2].state = 'unknown');
      reject(({ steps }) => steps[index + 2].afterSha256 = steps[9].afterSha256);
    }
    reject(({ starts }) => starts[8].journalSha256 = starts[9].journalSha256);
    reject(({ starts }) => starts[9].journalSha256 = starts[8].journalSha256);
    reject(({ steps }) => steps[10].beforeSha256 = steps[10].afterSha256);
    reject(({ steps }) => steps[11].beforeSha256 = steps[9].afterSha256);
  });
});

test('a new receipt binds the original signed payment to 111 even if every reported digest agrees', () => {
  cases(reject => {
    for (const key of ['height', 'blockHash', 'txid', 'signedDigest']) {
      reject(({ events, starts, steps, renewal, retry }) => {
        const { txid, signedDigest } = events[95];
        const record = { version: 1, state: 'confirmed', txid, signedDigest, height: 111, blockHash: events[99].tip };
        const { credit } = events[39];
        record[key] = { height: 109, blockHash: events[69].tip, txid: credit.txid, signedDigest: credit.signedDigest }[key];
        const digest = journalHash(record);
        renewal.journalSha256 = retry.journalSha256 = starts[9].journalSha256 = digest;
        steps[10].afterSha256 = steps[11].beforeSha256 = steps[11].afterSha256 = digest;
      });
    }
  });
});

test('only the first receipt replaces the file and both acknowledgments require directory sync', () => {
  cases(reject => {
    for (const key of ['renewal', 'retry']) {
      reject(({ controller }) => delete controller[key]);
      reject(({ controller }) => controller[key].directorySynced = false);
      reject(({ controller }) => controller[key].acknowledged = false);
      reject(({ controller }) => controller[key].height = 109);
      reject(({ controller }) => controller[key].sendCalls = 1);
      reject(({ controller }) => controller[key].sameFile = !controller[key].sameFile);
    }
    reject(({ renewal }) => renewal.outcome = 'reused');
    reject(({ retry }) => retry.outcome = 'replaced');
  });
});

test('renewal preserves the original pool recovery, guest identity and actual shutdown evidence', () => {
  cases((reject, { original, vm, fork }) => {
    const copy = structuredClone(original);
    verifyRenew(original, vm, fork);
    assert.deepEqual(original, copy);
    assert.throws(() => verifyRenew(original, !vm, fork), assert.AssertionError);
    assert.throws(() => verifyRenew(original, vm, fork === 'A' ? 'C' : 'A'), assert.AssertionError);
    assert.throws(() => verifyPool(original, vm, fork), assert.AssertionError);
    reject(({ events }) => events[87].inputUnspent = false);
    reject(({ events }) => events[90].sendCalls = 2);
    reject(({ events }) => events[91].txReceivedBytes = 0);
    reject(({ events }) => events.slice(100, 107).forEach(row => row.feeSats *= 2));
    reject(({ events }) => events[107].height = 110);
    reject(({ events }) => events[108].tip = events[69].tip);
    reject(({ events }) => events[109].daemonStopped = false);
  });
});

test('each report must pin the renewal worker, driver and previous recovery scripts', () => {
  cases(reject => {
    for (const path of ['lab/renew_trial.py', 'lab/payment_renew.py', 'lab/pool_trial.py']) {
      reject(({ controller }) => delete controller.source_sha256[path]);
      reject(({ controller }) => controller.source_sha256[path] = controller.source_sha256['lab/payment_resume.py']);
    }
    reject(({ controller }) => controller.source_sha256['lab/unexpected.py'] = '0'.repeat(64));
  });
});

test('controls and renewed receipts require independent trials beyond the previous pool archive', () => {
  const ids = verifyArchive();
  const prior = archivedPoolIds();
  assert.equal(new Set([...ids, ...prior]).size, ids.length + prior.length);
  assert.throws(() => verifyControls(name => read(name.replace('control-', 'fork-'), 30)), /independent/);
  const trial = read('fork-a-proc');
  const reused = read('fork-c-vm', 30).events[99].utxoHash;
  for (const row of trial.events.slice(100, 107)) row.utxoHash = reused;
  verifyRenew(trial, false, 'A');
  const repeat = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyRenewTrials(repeat, '-proc'), /independent/);
  assert.throws(() => verifyRenewTrials(read, '-other'), assert.AssertionError);
});
