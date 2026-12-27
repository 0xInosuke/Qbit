import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyDepth } from '../lab/verify-return-depth.mjs';
import { verifyArchive, verifyControls, verifyMoving, verifyMovingTrials } from '../lab/verify-return-moving.mjs';

function read(name, version = 37) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function exercise(check, { vm = false, control = false } = {}) {
  for (const fork of ['A', 'C']) {
    const name = [control ? 'control' : 'fork', fork.toLowerCase(), vm ? 'vm' : 'proc'].join('-');
    const original = read(name);
    const before = structuredClone(original);
    const verify = trial => verifyMoving(trial, vm, fork, control);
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

test('the first reader queries the miner and locked wallet on both sides of block 115', () => {
  exercise(reject => {
    reject(({ events }) => events[125] = events[131]);
    reject(({ events }) => events[126] = events[132]);
    reject(({ events }) => events[131] = events[125]);
    reject(({ events }) => events[132] = events[126]);
    reject(({ events }) => events[126] = events[126].id === 'A' ? events[124] : events[122]);
    reject(({ events }) => events.splice(125, 2));
    for (const index of [125, 126, 131, 132]) {
      reject(({ events }) => events[index].confirmations++);
      reject(({ events }) => events[index].utxoHash = events[119].utxoHash);
      reject(({ events }) => events[index].verified = false);
    }
    reject(({ events }) => events[126].walletLocked = false);
    reject(({ events }) => events[132].walletConfirmations--);
  });
});

test('a moving tip requires an explicit refusal with the original file and no acknowledgement', () => {
  exercise(reject => {
    for (const [field, value] of Object.entries({
      outcome: 'replaced', fromHeight: 113, toHeight: 116, exit: 77, sameFile: false, acknowledged: true,
    })) reject(({ moving }) => moving[field] = value);
    reject(({ moving }) => moving.directorySynced = true);
    reject(({ controller }) => delete controller.reconfirmation.moving);
    reject(({ starts, steps, moving }) => starts[10].exit = steps[12].exit = moving.exit = 0);
    reject(({ steps }) => steps[12].state = 'pending');
    reject(({ steps, first }) => steps[12].afterSha256 = first.journalSha256);
    reject(({ starts, steps, moving, first }) => {
      // Agreement among these records cannot authorize an early replacement.
      starts[10].journalSha256 = moving.journalSha256 = first.journalSha256;
      steps[12].beforeSha256 = steps[12].afterSha256 = first.journalSha256;
    });
  });
});

test('three separate readers cannot borrow preflight reads, mining events or the final audit', () => {
  exercise(reject => {
    for (const index of [0, 1, 2]) {
      reject(({ startedAfter }) => startedAfter[index]--);
      reject(({ starts }) => starts[index + 10].mode = 'recover-depth');
      reject(({ starts }) => starts[index + 10].reads[0]++);
      reject(({ steps }) => steps[index + 12].reads.pop());
    }
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [125, 126, 129, 130]);
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [131, 132, 135, 136]);
    reject(({ starts, steps }) => starts[12].reads = steps[14].reads = [144, 145]);
    reject(({ starts, steps }) => starts[12].reads = steps[14].reads = ['141', '142']);
    reject(({ audit }) => audit[0] = 138);
    reject(({ starts }) => starts.splice(10, 1));
    reject(({ steps }) => steps.push(steps[12]));
  });
});

test('the extension must preserve the active payment and every parent link across the refusal', () => {
  exercise(reject => {
    reject(({ events }) => events[127].id = 'C');
    reject(({ events }) => events[127].chainwork = events[121].chainwork);
    const rows = events => events.filter(row => row.event.startsWith('return-depth-'));
    for (const change of [
      row => row.activeInclusion.hash = row.tip,
      row => row.descendants[0] = row.inclusion.hash,
      row => row.inclusion.active = true,
      row => row.previous = row.tip,
      row => row.tipTransactions++,
      row => row.txid = row.signedDigest,
      row => row.feeSats++,
    ]) reject(({ events }) => rows(events).forEach(change));
  });
});

test('the restarted process replaces the receipt at 115 and reuses it at 116 with one debit and fee', () => {
  exercise(reject => {
    reject(({ events }) => events[133] = events[125]);
    reject(({ events }) => events[135].pending = 1);
    reject(({ events }) => events[136].walletLocked = false);
    reject(({ events }) => events[141] = events[133]);
    reject(({ events }) => events[142].walletConfirmations--);
    reject(({ first }) => first.sameFile = true);
    reject(({ first }) => first.directorySynced = false);
    reject(({ first, retry }) => first.height = retry.height = 115);
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.acknowledged = false);
    for (const field of ['sends', 'debitSats', 'feeSats', 'changeSats']) {
      reject(({ events }) => {
        for (const row of events.slice(118)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => events[145].debit.blockHash = events[145].tip);
  });
});

test('a pending control has no extension, refusal at 115 or later recovery process', () => {
  exercise(reject => {
    reject(({ controller }) => controller.reconfirmation.moving = { exit: 78 });
    reject(({ starts }) => starts[10].mode = 'recover-depth');
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 78);
    reject(({ first }) => first.acknowledged = true);
    reject(({ first }) => first.sameFile = false);
    reject(({ events }) => events[119].height = 114);
    reject(({ events }) => events[123].debit.sends++);
  }, { control: true });
  assert.throws(() => verifyControls(name => read(name, 36)), assert.AssertionError);
});

test('the moving reader and trial must match their sources, including all depth dependencies', () => {
  exercise((reject, original, fork) => {
    for (const name of ['moving_trial.py', 'payment_moving.py', 'depth_trial.py', 'payment_depth.py']) {
      reject(({ controller }) => delete controller.source_sha256['lab/' + name]);
    }
    reject(({ controller }) => controller.source_sha256['lab/payment_moving.py'] =
      controller.source_sha256['lab/payment_depth.py']);
    const prior = read(`fork-${fork.toLowerCase()}-proc`, 36);
    verifyDepth(prior, false, fork);
    assert.throws(() => verifyMoving(prior, false, fork), assert.AssertionError);
    assert.throws(() => verifyDepth(original, false, fork), assert.AssertionError);
  });
  assert.throws(() => verifyMovingTrials(read, '-unknown'), assert.AssertionError);
});

test('neither the previous archive nor a pending control supplies the new ledger digest', () => {
  const trial = read('fork-a-proc');
  const changed = name => name === 'fork-a-proc' ? trial : read(name);
  for (const version of [36, 37]) {
    const digest = read('control-c-proc', version).events[110].utxoHash;
    for (const row of trial.events.slice(138, 146)) row.utxoHash = digest;
    assert.equal(verifyMoving(trial, false, 'A').at(-1), digest);
    const check = version === 36 ? () => verifyMovingTrials(changed, '-proc') : () => verifyArchive(changed);
    assert.throws(check, /independent/);
  }
});

test('the six private guests retain their identities and links through both reads and shutdown', () => {
  exercise((reject, original, fork) => {
    reject(({ events }) => events[125].boot = events[126].boot);
    reject(({ events }) => events[126].channels = []);
    reject(({ events }) => events[131].channels = []);
    reject(({ events }) => events[132].boot = events[131].boot);
    reject(({ events }) => events[143].pendingSats = 1);
    reject(({ events }) => events[144].verified = false);
    reject(({ events }) => events[148].daemonStopped = false);
    reject(({ trial }) => trial.all_guests_powered_off = false);
    assert.throws(() => verifyMoving(original, false, fork), assert.AssertionError);
  }, { vm: true });
});
