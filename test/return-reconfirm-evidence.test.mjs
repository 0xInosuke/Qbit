import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { archivedCheckIds, verifyCheck } from '../lab/verify-return-renew-check.mjs';
import { verifyControls, verifyReconfirm, verifyReconfirmTrials } from '../lab/verify-return-reconfirm.mjs';

function read(name, version = 34) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function exercise(name, check) {
  const fork = name.split('-')[1].toUpperCase();
  const vm = name.endsWith('-vm');
  const control = name.startsWith('control-');
  const original = read(name);
  const before = structuredClone(original);
  verifyReconfirm(original, vm, fork, control);
  assert.deepEqual(original, before);

  function reject(change) {
    const trial = structuredClone(original);
    const { events, controller } = trial;
    const { supervisor: { starts }, steps, reconfirmation } = controller;
    change({ trial, events, controller, starts, steps, ...reconfirmation });
    assert.notDeepEqual(trial, original, String(change));
    assert.throws(() => verifyReconfirm(trial, vm, fork, control), assert.AssertionError, String(change));
  }
  check(reject, original);
}

function loopback(check) {
  for (const fork of ['a', 'c']) exercise(`fork-${fork}-proc`, check);
}

test('the reader observes the pending branch before mining and makes fresh reads for each receipt', () => {
  loopback(reject => {
    reject(({ starts }) => starts[10].mode = 'check-renewal');
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [112, 113, 123, 124]);
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [117, 118, 121, 124]);
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [123, 124]);
    reject(({ starts, steps }) => starts[11].exit = steps[13].exit = 77);
    reject(({ steps }) => steps[12].state = 'pending');
    reject(({ steps }) => steps.splice(13, 1));
    reject(({ starts }) => starts.push(starts[11]));
    reject(({ events }) => events[117] = events[103]);
    reject(({ events }) => events[118].walletLocked = false);
    reject(({ events }) => events[123] = events[117]);
    reject(({ events }) => events[124].pending = 1);
    reject(({ events }) => events[125].tip = events[99].tip);
    reject(({ events }) => events[126].walletConfirmations = 0);
  });
});

test('B mines exactly the original signed return on the winning branch at 113', () => {
  loopback(reject => {
    reject(({ events }) => events[119].id = 'A');
    reject(({ events }) => events[119].chainwork = events[110].chainwork);
    reject(({ events }) => events[119].pending = 1);
    reject(({ events }) => events[119].walletCount = 1);
    for (const change of [
      row => row.previous = row.inclusion.hash,
      row => row.inclusion.active = true,
      row => row.inclusion.hash = row.orphan109,
      row => row.inclusion.previous = row.previous,
      row => row.block109 = row.orphan109,
      row => row.txid = row.signedDigest,
      row => row.tipTransactions++,
      row => row.confirmations++,
      row => row.verified = false,
      row => row.feeSats++,
    ]) {
      reject(({ events }) => events.slice(120, 130).forEach(change));
    }
  });
});

test('the replacement and its retry require one durable transition to the active block', () => {
  loopback(reject => {
    reject(({ first }) => first.sameFile = true);
    reject(({ first }) => first.directorySynced = false);
    reject(({ first }) => first.acknowledged = false);
    reject(({ first }) => first.height = 111);
    reject(({ retry }) => retry.outcome = 'replaced');
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.directorySynced = false);
    reject(({ retry }) => retry.sendCalls = 1);
    reject(({ starts, steps }) => starts[10].journalSha256 = steps[12].beforeSha256 = steps[10].beforeSha256);
    reject(({ events, starts, steps, first, retry }) => {
      // Even consistent worker reports cannot move the payment to an empty parent.
      const { txid, signedDigest, previous } = events[121];
      const wrong = journalHash({ version: 1, state: 'confirmed', txid, signedDigest, height: 113, blockHash: previous });
      first.journalSha256 = retry.journalSha256 = starts[11].journalSha256 = wrong;
      steps[12].afterSha256 = steps[13].beforeSha256 = steps[13].afterSha256 = wrong;
    });
  });
});

test('every wallet and the final audit retain one debit, one fee and zero pending funds', () => {
  loopback(reject => {
    for (const field of ['sends', 'feeSats', 'debitSats', 'changeSats', 'confirmations']) {
      reject(({ events }) => {
        for (const row of events.slice(120, 130)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => events[122].debit.blockHash = events[99].tip);
    reject(({ events }) => events[120].spendableSats = events[109].spendableSats);
    reject(({ events }) => events[127].pendingSats = 1);
    reject(({ events }) => events[128].utxoHash = events[110].utxoHash);
    reject(({ events }) => delete events[129].debit);
    reject(({ audit }) => audit[2] = 122);
    reject(({ events }) => events[130].height = 112);
    reject(({ events }) => events[131].pending = 1);
    reject(({ events }) => events[132].daemonStopped = false);
  });
});

test('without a block, both pairs of reads leave the journal untouched and the receipt withheld', () => {
  for (const name of ['control-a-proc', 'control-c-proc']) {
    exercise(name, (reject, original) => {
      reject(({ first }) => first.acknowledged = true);
      reject(({ first }) => first.sameFile = false);
      reject(({ first }) => first.directorySynced = true);
      reject(({ controller }) => controller.reconfirmation.retry = controller.retry);
      reject(({ controller }) => controller.reconfirmation.first.pending = controller.retry.pending = false);
      reject(({ steps }) => steps[12].afterSha256 = steps[10].beforeSha256);
      reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 0);
      reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [117, 118, 117, 118]);
      reject(({ events }) => events[119].event = 'mine-reconfirmation');
      reject(({ events }) => events[120].walletLocked = false);
      reject(({ events }) => events[123].debit.sends++);
      reject(({ events }) => events[126].height = 113);
      reject(({ controller }) => delete controller.source_sha256['lab/payment_reconfirm.py']);
      assert.throws(() => verifyReconfirm(original, false, 'A'), assert.AssertionError);
    });
  }
  assert.throws(() => verifyControls(name => read(name.replace('control-', 'fork-'))), assert.AssertionError);
});

test('the new worker, driver and guest cannot be substituted with a previous version', () => {
  const guest = 'lab/spend-guest.mjs';
  const older = read('fork-a-proc', 33);
  loopback((reject, original) => {
    reject(({ trial }) => trial.source_sha256[guest] = older.source_sha256[guest]);
    reject(({ controller }) => delete controller.source_sha256['lab/reconfirm_trial.py']);
    reject(({ controller }) => controller.source_sha256['lab/payment_reconfirm.py'] =
      controller.source_sha256['lab/payment_renew_check.py']);
    reject(({ controller }) => controller.retry.acknowledged = true);
    reject(({ events }) => events[90].sendCalls++);
    assert.throws(() => verifyCheck(original, false, 'A'), assert.AssertionError);
  });
  assert.throws(() => verifyReconfirm(older, false, 'A'), assert.AssertionError);
  assert.throws(() => verifyReconfirmTrials(read, '-unknown'), assert.AssertionError);
});

test('the new UTXO digest cannot be reused from this payment or an unrelated archived trial', () => {
  const trial = read('fork-a-proc');
  const setDigest = digest => {
    for (const row of trial.events.slice(120, 130)) row.utxoHash = digest;
  };
  for (const index of [0, 99, 110, 119]) {
    setDigest(trial.events[index].tip);
    assert.throws(() => verifyReconfirm(trial, false, 'A'), assert.AssertionError);
  }
  setDigest(read('control-c-proc', 33).events[101].utxoHash);
  const ids = verifyReconfirm(trial, false, 'A');
  assert.ok(archivedCheckIds().includes(ids.at(-1)));
  assert.throws(() => verifyReconfirmTrials(name => name === 'fork-a-proc' ? trial : read(name), '-proc'),
    /independent/);
});

test('the miner and wallet identities and isolated links survive reconfirmation and shutdown in both VM runs', () => {
  for (const fork of ['A', 'C']) {
    exercise(`fork-${fork.toLowerCase()}-vm`, (reject, original) => {
      reject(({ events }) => events[119].boot = events[120].boot);
      reject(({ events }) => events[121].channels = []);
      reject(({ events }) => events[124].boot = events[123].boot);
      reject(({ events }) => events[126].channels.push('10.17.17.2'));
      reject(({ events }) => events[130].boot = events[131].boot);
      assert.throws(() => verifyReconfirm(original, false, fork), assert.AssertionError);
      assert.throws(() => verifyReconfirm(original, true, fork === 'A' ? 'C' : 'A'), assert.AssertionError);
    });
  }
});
