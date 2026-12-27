import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyMoving } from '../lab/verify-return-moving.mjs';
import { verifyArchive, verifyControls, verifySplit, verifySplitTrials } from '../lab/verify-return-split.mjs';

function read(name, version = 38) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function exercise(check, { vm = false, control = false } = {}) {
  for (const fork of ['A', 'C']) {
    const name = [control ? 'control' : 'fork', fork.toLowerCase(), vm ? 'vm' : 'proc'].join('-');
    const original = read(name);
    const before = structuredClone(original);
    const verify = trial => verifySplit(trial, vm, fork, control);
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

test('B reports 114 before the child is mined and the locked wallet reports 115 in that same pair', () => {
  exercise(reject => {
    reject(({ events }) => events[127] = events[130]);
    reject(({ events }) => events[132] = events[126]);
    reject(({ events }) => events[132] = events[132].id === 'A' ? events[131] : events[129]);
    reject(({ events }) => events[126].walletLocked = false);
    reject(({ events }) => events[132].walletConfirmations--);
    reject(({ events }) => events.splice(127, 1));
    for (const index of [125, 126, 127, 132]) {
      reject(({ events }) => events[index].height++);
      reject(({ events }) => events[index].utxoHash = events[119].utxoHash);
      reject(({ events }) => events[index].verified = false);
    }
    // Move the second miner read past the extension, even changing the
    // recorded positions and giving it a matching new tip.
    reject(({ events, starts, steps }) => {
      events.splice(127, 1);
      events.splice(131, 0, events[129]);
      starts[10].reads = steps[12].reads = [125, 126, 131, 132];
    });
  });
});

test('a split observation needs its own refusal and cannot publish or alter the displaced receipt', () => {
  exercise(reject => {
    for (const [field, value] of Object.entries({
      outcome: 'advanced', minerHeight: 115, walletHeight: 114, exit: 78, acknowledged: true, sameFile: false,
    })) reject(({ split }) => split[field] = value);
    reject(({ controller }) => delete controller.reconfirmation.split);
    reject(({ split }) => split.directorySynced = true);
    reject(({ starts, steps, split }) => starts[10].exit = steps[12].exit = split.exit = 0);
    reject(({ steps }) => steps[12].state = 'pending');
    reject(({ steps, first }) => steps[12].afterSha256 = first.journalSha256);
    reject(({ starts, steps, split, first }) => {
      starts[10].journalSha256 = split.journalSha256 = first.journalSha256;
      steps[12].beforeSha256 = steps[12].afterSha256 = first.journalSha256;
    });
  });
});

test('each split recovery process must issue its own reads before the final three-node audit', () => {
  exercise(reject => {
    for (const index of [0, 1, 2]) {
      reject(({ startedAfter }) => startedAfter[index]--);
      reject(({ starts }) => starts[index + 10].mode = 'recover-moving');
      reject(({ starts }) => starts[index + 10].reads[0]++);
      reject(({ steps }) => steps[index + 12].reads.pop());
    }
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [125, 126, 125, 132]);
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [125, 126, 127, 131]);
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [130, 132, 135, 136]);
    reject(({ starts, steps }) => starts[12].reads = steps[14].reads = [144, 145]);
    reject(({ audit }) => audit[0] = 138);
    reject(({ starts }) => starts.splice(10, 1));
    reject(({ steps }) => steps.push(steps[12]));
  });
});

test('a split pair must straddle a direct empty child on the same branch with the same inclusion', () => {
  exercise(reject => {
    reject(({ events }) => events[128].id = 'C');
    reject(({ events }) => events[128].chainwork = events[121].chainwork);
    for (const change of [
      row => row.activeInclusion.hash = row.tip,
      row => row.descendants[0] = row.inclusion.hash,
      row => row.inclusion.active = true,
      row => row.previous = row.tip,
      row => row.tipTransactions++,
      row => row.txid = row.signedDigest,
      row => row.feeSats++,
    ]) reject(({ events }) => events.filter(row => row.event === 'return-depth-115').forEach(change));
  });
});

test('the stable retry after a split records 113 once and keeps a single debit and fee at 116', () => {
  exercise(reject => {
    reject(({ events }) => events[133] = events[127]);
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

test('pending controls withhold payment at 112 without claiming a split or stable confirmation', () => {
  exercise(reject => {
    reject(({ controller }) => controller.reconfirmation.split = { exit: 79 });
    reject(({ starts }) => starts[10].mode = 'recover-moving');
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 79);
    reject(({ first }) => first.acknowledged = true);
    reject(({ first }) => first.sameFile = false);
    reject(({ events }) => events[119].height = 114);
    reject(({ events }) => events[123].debit.sends++);
  }, { control: true });
  assert.throws(() => verifyControls(name => read(name, 37)), assert.AssertionError);
});

test('split recovery pins the controller, reader and reused helpers and rejects the prior schedule', () => {
  exercise((reject, original, fork) => {
    for (const name of ['split_trial.py', 'payment_split.py', 'payment_moving.py', 'depth_trial.py', 'payment_depth.py']) {
      reject(({ controller }) => delete controller.source_sha256['lab/' + name]);
    }
    reject(({ controller }) => controller.source_sha256['lab/payment_split.py'] =
      controller.source_sha256['lab/payment_moving.py']);
    const prior = read(`fork-${fork.toLowerCase()}-proc`, 37);
    verifyMoving(prior, false, fork);
    assert.throws(() => verifySplit(prior, false, fork), assert.AssertionError);
    assert.throws(() => verifyMoving(original, false, fork), assert.AssertionError);
  });
  assert.throws(() => verifySplitTrials(read, '-unknown'), assert.AssertionError);
});

test('the split recovery ledger digest cannot come from either preceding archive', () => {
  const trial = read('fork-a-proc');
  const changed = name => name === 'fork-a-proc' ? trial : read(name);
  for (const version of [36, 37]) {
    const digest = read('control-c-proc', version).events[110].utxoHash;
    for (const row of trial.events.slice(138, 146)) row.utxoHash = digest;
    assert.equal(verifySplit(trial, false, 'A').at(-1), digest);
    assert.throws(() => verifySplitTrials(changed, '-proc'), /independent/);
  }
});

test('a split recovery cannot reuse a pending control observation from the same release', () => {
  const trial = read('fork-a-proc');
  const digest = read('control-c-proc').events[110].utxoHash;
  for (const row of trial.events.slice(138, 146)) row.utxoHash = digest;
  assert.equal(verifySplit(trial, false, 'A').at(-1), digest);
  assert.throws(() => verifyArchive(name => name === 'fork-a-proc' ? trial : read(name)), /independent/);
});

test('split observations retain the same guest boots and authenticated channels through shutdown', () => {
  exercise((reject, original, fork) => {
    reject(({ events }) => events[125].boot = events[126].boot);
    reject(({ events }) => events[126].channels = []);
    reject(({ events }) => events[127].boot = events[126].boot);
    reject(({ events }) => events[132].channels = []);
    reject(({ events }) => events[132].boot = events[130].boot);
    reject(({ events }) => events[143].pendingSats = 1);
    reject(({ events }) => events[144].verified = false);
    reject(({ events }) => events[148].daemonStopped = false);
    reject(({ trial }) => trial.all_guests_powered_off = false);
    assert.throws(() => verifySplit(original, false, fork), assert.AssertionError);
  }, { vm: true });
});
