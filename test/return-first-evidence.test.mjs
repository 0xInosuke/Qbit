import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyControls, verifyFirst, verifyFirstTrials } from '../lab/verify-return-first.mjs';
import { verifySplit } from '../lab/verify-return-split.mjs';

function read(name, version = 39) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function exercise(check, { vm = false, control = false } = {}) {
  for (const fork of ['A', 'C']) {
    const name = [control ? 'control' : 'fork', fork.toLowerCase(), vm ? 'vm' : 'proc'].join('-');
    const original = read(name);
    const verify = trial => verifyFirst(trial, vm, fork, control);
    verify(original);
    assert.deepEqual(original, read(name));
    function reject(change) {
      const trial = structuredClone(original);
      const { events, controller } = trial;
      const { supervisor: { starts }, steps, reconfirmation } = controller;
      change({ trial, events, controller, starts, steps, ...reconfirmation });
      assert.notDeepEqual(trial, original, String(change));
      assert.throws(() => verify(trial), assert.AssertionError, String(change));
    }
    check(reject, original, fork, name);
  }
}

test('the first request sees B at 114 and the first locked wallet reply sees its child at 115', () => {
  exercise(reject => {
    reject(({ events }) => events[125] = events[128]);
    reject(({ events }) => events[130] = events[130].id === 'A' ? events[122] : events[124]);
    reject(({ events }) => events[130] = events[130].id === 'A' ? events[129] : events[127]);
    reject(({ events }) => events[130].walletLocked = false);
    reject(({ events }) => events[130].walletConfirmations--);
    reject(({ events }) => events.splice(125, 1));
    for (const index of [125, 130]) {
      reject(({ events }) => events[index].verified = false);
      reject(({ events }) => events[index].utxoHash = events[119].utxoHash);
      reject(({ events }) => events[index].txid = events[index].signedDigest);
    }
  });
});

test('the initial reader stops after two reads without borrowing a snapshot or querying another pair', () => {
  exercise(reject => {
    for (const reads of [[123, 130], [125, 128], [125, 130, 131, 132], [125, 126, 127, 132]]) {
      reject(({ starts, steps }) => starts[10].reads = steps[12].reads = reads);
    }
    // Reorder the events and adjust both histories to claim that B
    // responded after mining. The two matching views cannot prove a split.
    reject(({ events, starts, steps }) => {
      events.splice(125, 1);
      events.splice(129, 0, events[127]);
      starts[10].reads = steps[12].reads = [129, 130];
    });
    reject(({ starts, steps }) => {
      starts.splice(10, 1);
      steps.splice(12, 1);
    });
  });
});

test('the first split preserves the displaced file without issuing a confirmation', () => {
  exercise(reject => {
    for (const [field, value] of Object.entries({
      outcome: 'displaced', minerHeight: 115, walletHeight: 114, exit: 78, acknowledged: true, sameFile: false,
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

test('the first split spans one empty block and retains the same payment and inclusion', () => {
  exercise(reject => {
    reject(({ events }) => events[126].id = 'C');
    reject(({ events }) => events[126].chainwork = events[121].chainwork);
    for (const change of [
      row => row.activeInclusion.hash = row.tip,
      row => row.descendants.reverse(),
      row => row.inclusion.active = true,
      row => row.previous = row.tip,
      row => row.tipTransactions++,
      row => row.feeSats++,
    ]) reject(({ events }) => events.filter(row => row.event === 'return-depth-115').forEach(change));
  });
});

test('each process after the first split needs its own ordered observations before the audit', () => {
  exercise(reject => {
    for (const index of [0, 1, 2]) {
      reject(({ startedAfter }) => startedAfter[index]--);
      reject(({ starts }) => starts[index + 10].mode = 'recover-depth');
      reject(({ starts }) => starts[index + 10].reads[0]++);
      reject(({ steps }) => steps[index + 12].reads.pop());
    }
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [128, 130, 133, 134]);
    reject(({ starts, steps }) => starts[12].reads = steps[14].reads = [142, 143]);
    reject(({ audit }) => audit[0] = 136);
    reject(({ events }) => events[131] = events[125]);
    reject(({ events }) => events[134].walletLocked = false);
    reject(({ events }) => events[139] = events[131]);
    reject(({ events }) => events[140].walletConfirmations--);
  });
});

test('stable readers after an initial split store 113 once and preserve a single debit and fee', () => {
  exercise(reject => {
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
    reject(({ events }) => events[143].debit.blockHash = events[143].tip);
  });
});

test('pending first pair controls at 112 cannot claim a split or a stable receipt', () => {
  exercise(reject => {
    reject(({ controller }) => controller.reconfirmation.split = { exit: 79 });
    reject(({ starts }) => starts[10].mode = 'recover-moving');
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 79);
    reject(({ first }) => first.acknowledged = true);
    reject(({ first }) => first.sameFile = false);
    reject(({ events }) => events[119].height = 114);
    reject(({ events }) => events[123].debit.sends++);
    reject(({ controller }) => delete controller.source_sha256['lab/first_trial.py']);
  }, { control: true });
  assert.throws(() => verifyControls(name => read(name, 38)), assert.AssertionError);
});

test('first pair reports bind the new driver and cannot pass as second pair observations', () => {
  exercise((reject, original, fork, name) => {
    for (const path of ['first_trial.py', 'split_trial.py', 'payment_split.py', 'payment_moving.py', 'depth_trial.py']) {
      reject(({ controller }) => delete controller.source_sha256['lab/' + path]);
    }
    reject(({ controller }) => controller.source_sha256['lab/first_trial.py'] =
      controller.source_sha256['lab/split_trial.py']);
    const prior = read(name, 38);
    verifySplit(prior, false, fork);
    prior.controller.source_sha256 = original.controller.source_sha256;
    assert.throws(() => verifyFirst(prior, false, fork), assert.AssertionError);
    assert.throws(() => verifySplit(original, false, fork), assert.AssertionError);
  });
  assert.throws(() => verifyFirstTrials(read, '-unknown'), assert.AssertionError);
});

test('first pair loopback observations must be independent of every earlier depth and split trial', () => {
  const trial = read('fork-a-proc');
  const changed = name => name === 'fork-a-proc' ? trial : read(name);
  for (const version of [36, 37, 38]) {
    const digest = read('control-c-proc', version).events[110].utxoHash;
    for (const row of trial.events.slice(136, 144)) row.utxoHash = digest;
    assert.equal(verifyFirst(trial, false, 'A').at(-1), digest);
    assert.throws(() => verifyFirstTrials(changed, '-proc'), /independent/);
  }
});

test('a first pair recovery cannot borrow observations from a pending control in the same archive', () => {
  const trial = read('fork-a-proc');
  const digest = read('control-c-proc').events[110].utxoHash;
  for (const row of trial.events.slice(136, 144)) row.utxoHash = digest;
  assert.equal(verifyFirst(trial, false, 'A').at(-1), digest);
  assert.throws(() => verifyArchive(name => name === 'fork-a-proc' ? trial : read(name)), /independent/);
});

test('guest first pair reads retain boot identity and authenticated links through the final audit', () => {
  exercise((reject, original, fork) => {
    reject(({ events }) => events[125].boot = events[130].boot);
    reject(({ events }) => events[125].channels = []);
    reject(({ events }) => events[130].channels = []);
    reject(({ events }) => events[130].boot = events[128].boot);
    reject(({ events }) => events[141].pendingSats = 1);
    reject(({ events }) => events[142].verified = false);
    reject(({ events }) => events[146].daemonStopped = false);
    reject(({ trial }) => trial.all_guests_powered_off = false);
    assert.throws(() => verifyFirst(original, false, fork), assert.AssertionError);
  }, { vm: true });
});
