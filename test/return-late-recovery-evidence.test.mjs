import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyControls, verifyLate, verifyLateTrials } from '../lab/verify-return-late-recovery.mjs';
import { archivedReconfirmIds, verifyReconfirm } from '../lab/verify-return-reconfirm.mjs';

function read(name, version = 35) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

// Exercise each fork with its own fresh records. Change only a disposable
// copy and require the verifier to preserve the original evidence.
function exercise(check, { vm = false, control = false } = {}) {
  for (const fork of ['A', 'C']) {
    const name = [control ? 'control' : 'fork', fork.toLowerCase(), vm ? 'vm' : 'proc'].join('-');
    const original = read(name);
    const verify = trial => verifyLate(trial, vm, fork, control);
    const before = structuredClone(original);
    verify(original);
    function reject(change) {
      const trial = structuredClone(original);
      const { events, controller } = trial;
      const { supervisor: { starts }, steps, reconfirmation } = controller;
      change({ trial, events, controller, starts, steps, ...reconfirmation });
      assert.notDeepEqual(trial, original, String(change));
      assert.throws(() => verify(trial), assert.AssertionError, String(change));
    }
    check(reject, original, fork);
    assert.deepEqual(original, before);
  }
}

test('all three peers must see block 113 before the late worker makes its own two pairs of reads', () => {
  exercise(reject => {
    reject(({ controller }) => delete controller.reconfirmation.startedAfter);
    reject(({ startedAfter }) => startedAfter[0] = 116);
    reject(({ startedAfter }) => startedAfter[0] = 119);
    reject(({ startedAfter }) => startedAfter[1] = 123);
    reject(({ starts }) => starts[10].mode = 'reconfirm');
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [117, 118, 123, 124]);
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [121, 122, 121, 122]);
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [123, 124]);
    reject(({ events }) => events[117].walletCount = 1);
    reject(({ events }) => events[117].id = 'C');
    reject(({ events }) => events[119].pending = 1);
    reject(({ events }) => events[121] = events[112]);
    reject(({ events }) => events[122] = events[122].id === 'A' ? events[120] : events[118]);
    reject(({ events }) => events[123].tip = events[99].tip);
    reject(({ events }) => events[124].walletLocked = false);
    reject(({ events }) => events[125].confirmations = 0);
    reject(({ events }) => events[126].verified = false);
  });
});

test('even unanimous reports at 113 must preserve the signed return and the displaced inclusion at 111', () => {
  exercise(reject => {
    for (const change of [
      row => row.previous = row.inclusion.hash,
      row => row.inclusion.hash = row.orphan109,
      row => row.inclusion.active = true,
      row => row.inclusion.previous = row.previous,
      row => row.block109 = row.orphan109,
      row => row.txid = row.signedDigest,
      row => row.signedDigest = row.txid,
      row => row.tipTransactions++,
      row => row.feeSats++,
    ]) reject(({ events }) => events.slice(118, 130).forEach(change));
    reject(({ controller }) => controller.renewalLoss.lockHeld = false);
    reject(({ controller }) => controller.retry.acknowledged = true);
    reject(({ events }) => events[116].debit.confirmations = 1);
  });
});

test('the late replacement and retry share exactly one durable receipt tied to the newly mined block', () => {
  exercise(reject => {
    reject(({ first }) => first.sameFile = true);
    reject(({ first }) => first.directorySynced = false);
    reject(({ first }) => first.acknowledged = false);
    reject(({ retry }) => retry.outcome = 'replaced');
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.directorySynced = false);
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 77);
    reject(({ starts, steps }) => starts[11].journalSha256 = steps[13].beforeSha256 = starts[10].journalSha256);
    reject(({ events, starts, steps, first, retry }) => {
      // Bind every report to the parent instead of the actual inclusion.
      const { txid, signedDigest, previous } = events[119];
      const wrong = journalHash({ version: 1, state: 'confirmed', txid, signedDigest, height: 113, blockHash: previous });
      first.journalSha256 = retry.journalSha256 = starts[11].journalSha256 = wrong;
      steps[12].afterSha256 = steps[13].beforeSha256 = steps[13].afterSha256 = wrong;
    });
  });
});

test('late recovery preserves one debit and one fee through the independent wallet audit and shutdown', () => {
  exercise(reject => {
    for (const field of ['sends', 'debitSats', 'feeSats', 'changeSats']) {
      reject(({ events }) => {
        for (const row of events.slice(118, 130)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => events[118].spendableSats = events[109].spendableSats);
    reject(({ events }) => events[120].debit.blockHash = events[99].tip);
    reject(({ audit }) => audit[0] = 118);
    reject(({ events }) => events[127].pendingSats = 1);
    reject(({ events }) => events[128].utxoHash = events[110].utxoHash);
    reject(({ events }) => delete events[129].debit);
    reject(({ events }) => events[130].height = 112);
    reject(({ events }) => events[132].daemonStopped = false);
  });
});

test('late controls cannot replace a stale receipt when the return stays pending at 112', () => {
  exercise(reject => {
    reject(({ startedAfter }) => startedAfter[0] = 120);
    reject(({ startedAfter }) => startedAfter.push(120));
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [112, 113, 119, 120]);
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 0);
    reject(({ events }) => events[117].event = 'mine-reconfirmation');
    reject(({ events }) => events[120].walletLocked = false);
    reject(({ first }) => first.acknowledged = true);
    reject(({ first }) => first.sameFile = false);
    reject(({ controller }) => controller.reconfirmation.retry = controller.retry);
    reject(({ steps }) => steps[12].afterSha256 = steps[10].beforeSha256);
    reject(({ events }) => events[123].debit.sends++);
    reject(({ events }) => events[126].height = 113);
  }, { control: true });
  assert.throws(() => verifyControls(name => read(name.replace('control-', 'fork-'))), assert.AssertionError);
});

test('a recovery that straddles mining cannot stand in for one that starts later', () => {
  exercise((reject, original, fork) => {
    reject(({ controller }) => delete controller.source_sha256['lab/late_trial.py']);
    reject(({ controller }) => controller.source_sha256['lab/payment_late.py'] =
      controller.source_sha256['lab/payment_reconfirm.py']);
    reject(({ controller }) => delete controller.source_sha256['lab/reconfirm_trial.py']);
    const earlier = read(`fork-${fork.toLowerCase()}-proc`, 34);
    verifyReconfirm(earlier, false, fork);
    assert.throws(() => verifyReconfirm(original, false, fork), assert.AssertionError);
    assert.throws(() => verifyLate(earlier, false, fork), assert.AssertionError);
    reject(({ events }) => events.splice(117, 6, events[112], events[113], ...events.slice(117, 121)));
  });
  assert.throws(() => verifyLateTrials(read, '-unknown'), assert.AssertionError);
});

test('late confirmation must use fresh observations across both the current and prior archive', () => {
  const trial = read('fork-a-proc');
  const setDigest = digest => {
    for (const row of trial.events.slice(118, 130)) row.utxoHash = digest;
  };
  for (const index of [0, 99, 110, 117]) {
    setDigest(trial.events[index].tip);
    assert.throws(() => verifyLate(trial, false, 'A'), assert.AssertionError);
  }
  const prior = read('fork-c-proc', 34).events[121].utxoHash;
  assert.ok(archivedReconfirmIds().includes(prior));
  setDigest(prior);
  assert.equal(verifyLate(trial, false, 'A').at(-1), prior);
  assert.throws(() => verifyLateTrials(name => name === 'fork-a-proc' ? trial : read(name), '-proc'), /independent/);
});

test('both late guest trials require distinct VM identities, isolated channels and shutdown', () => {
  exercise((reject, original, fork) => {
    reject(({ events }) => events[117].boot = events[118].boot);
    reject(({ events }) => events[119].channels = []);
    reject(({ events }) => events[122].boot = events[121].boot);
    reject(({ events }) => events[125].channels = []);
    reject(({ events }) => events[130].boot = events[131].boot);
    reject(({ trial }) => trial.all_guests_powered_off = false);
    assert.throws(() => verifyLate(original, false, fork), assert.AssertionError);
    assert.throws(() => verifyLate(original, true, fork === 'A' ? 'C' : 'A'), assert.AssertionError);
  }, { vm: true });
});
