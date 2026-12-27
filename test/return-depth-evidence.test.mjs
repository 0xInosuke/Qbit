import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyControls, verifyDepth, verifyDepthTrials } from '../lab/verify-return-depth.mjs';
import { verifyLate } from '../lab/verify-return-late-recovery.mjs';
import { archivedGuestVersion } from '../lab/verify-spend.mjs';

function read(name, version = 36) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function exercise(check, { vm = false, control = false } = {}) {
  for (const fork of ['A', 'C']) {
    const name = [control ? 'control' : 'fork', fork.toLowerCase(), vm ? 'vm' : 'proc'].join('-');
    const original = read(name);
    const verify = trial => verifyDepth(trial, vm, fork, control);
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

test('the depth worker starts at 115 and a new process reads both peers at 116', () => {
  exercise(reject => {
    reject(({ startedAfter }) => startedAfter[0] = 120);
    reject(({ startedAfter }) => startedAfter[1] = 132);
    reject(({ starts }) => starts[10].mode = 'recover-late');
    reject(({ starts, steps }) => starts[10].reads = steps[12].reads = [127, 128, 131, 132]);
    reject(({ starts, steps }) => starts[11].reads = steps[13].reads = [131, 132]);
    reject(({ events }) => events[129] = events[123]);
    reject(({ events }) => events[130] = events[130].id === 'A' ? events[128] : events[126]);
    reject(({ events }) => events[131].pending = 1);
    reject(({ events }) => events[132].walletLocked = false);
    reject(({ events }) => events[137] = events[129]);
    reject(({ events }) => events[138].walletConfirmations--);
  });
});

test('every child must be empty and descend from the original inclusion at 113', () => {
  exercise(reject => {
    for (const index of [121, 125, 133]) {
      reject(({ events }) => events[index].walletCount++);
      reject(({ events }) => events[index].id = 'A');
      reject(({ events }) => events[index].chainwork = events[117].chainwork);
      reject(({ events }) => events[index + 1].tipTransactions++);
      reject(({ events }) => events[index + 2].previous = events[110].tip);
      reject(({ events }) => events[index + 3].descendants.pop());
    }
    reject(({ events }) => events[134].descendants.reverse());
    reject(({ events }) => events[136].tip = events[125].tip);
  });
});

test('agreement alone cannot substitute an incorrect branch, payment or confirmation count', () => {
  exercise(reject => {
    const rows = events => events.filter(row => row.event.startsWith('return-depth-'));
    for (const change of [
      row => row.activeInclusion.hash = row.tip,
      row => row.activeInclusion.height = row.height,
      row => row.activeInclusion.previous = row.previous,
      row => row.activeInclusion.active = false,
      row => row.inclusion.active = true,
      row => row.descendants[0] = row.inclusion.hash,
      row => row.txid = row.signedDigest,
      row => row.feeSats++,
      row => row.confirmations--,
    ]) reject(({ events }) => rows(events).forEach(change));
    for (const field of ['sends', 'debitSats', 'feeSats', 'changeSats', 'confirmations']) {
      reject(({ events }) => {
        for (const row of rows(events)) if (row.debit) row.debit[field]++;
      });
    }
    reject(({ events }) => {
      for (const row of rows(events)) if (row.debit) row.debit.blockHash = row.tip;
    });
  });
});

test('a single durable receipt must name block 113 through replacement and retry', () => {
  exercise(reject => {
    reject(({ first }) => first.sameFile = true);
    reject(({ first }) => first.directorySynced = false);
    reject(({ retry }) => retry.outcome = 'replaced');
    reject(({ retry }) => retry.sameFile = false);
    reject(({ retry }) => retry.acknowledged = false);
    for (const index of [125, 133]) {
      reject(({ events, starts, steps, first, retry }) => {
        // A consistent journal naming either reader tip still identifies the wrong block.
        const { txid, signedDigest } = events[119];
        const { height, tip } = events[index];
        const digest = journalHash({ version: 1, state: 'confirmed', txid, signedDigest, height, blockHash: tip });
        first.height = retry.height = height;
        first.journalSha256 = retry.journalSha256 = starts[11].journalSha256 = digest;
        steps[12].afterSha256 = steps[13].beforeSha256 = steps[13].afterSha256 = digest;
      });
    }
  });
});

test('both controls keep the receipt at 111 withheld while the payment remains pending at 112', () => {
  exercise(reject => {
    reject(({ startedAfter }) => startedAfter[0] = 128);
    reject(({ starts }) => starts[10].mode = 'recover-late');
    reject(({ starts, steps }) => starts[10].exit = steps[12].exit = 0);
    reject(({ steps }) => steps[12].afterSha256 = steps[10].beforeSha256);
    reject(({ events }) => events[120].confirmations = 3);
    reject(({ first }) => first.acknowledged = true);
    reject(({ first }) => first.sameFile = false);
    reject(({ events }) => events[123].debit.sends++);
    reject(({ events }) => events[126].height = 116);
  }, { control: true });
  assert.throws(() => verifyControls(name => read(name, 35)), assert.AssertionError);
});

test('depth evidence requires the extended guest and both new recovery scripts', () => {
  const guest = 'lab/spend-guest.mjs';
  const older = read('fork-a-proc', 35);
  assert.equal(archivedGuestVersion(older.source_sha256), 34);
  verifyLate(older, false, 'A');
  assert.throws(() => verifyDepth(older, false, 'A'), assert.AssertionError);
  exercise((reject, original, fork) => {
    reject(({ trial }) => trial.source_sha256[guest] = older.source_sha256[guest]);
    reject(({ controller }) => delete controller.source_sha256['lab/depth_trial.py']);
    reject(({ controller }) => controller.source_sha256['lab/payment_depth.py'] =
      controller.source_sha256['lab/payment_late.py']);
    reject(({ controller }) => delete controller.source_sha256['lab/late_trial.py']);
    assert.throws(() => verifyLate(original, false, fork), assert.AssertionError);
  });
  assert.throws(() => verifyDepthTrials(read, '-unknown'), assert.AssertionError);
});

test('the ledger at 116 must have a fresh digest across current and archived trials', () => {
  const trial = read('fork-a-proc');
  function setDigest(digest) {
    for (const row of trial.events.slice(134, 142)) row.utxoHash = digest;
  }
  for (const index of [0, 99, 117, 121, 125, 133]) {
    setDigest(trial.events[index].tip);
    assert.throws(() => verifyDepth(trial, false, 'A'), assert.AssertionError);
  }
  const prior = read('control-c-proc', 35).events[110].utxoHash;
  setDigest(prior);
  assert.equal(verifyDepth(trial, false, 'A').at(-1), prior);
  assert.throws(() => verifyDepthTrials(name => name === 'fork-a-proc' ? trial : read(name), '-proc'), /independent/);
});

test('both guest forks require stable private links, a final three-node audit and clean shutdown', () => {
  exercise((reject, original, fork) => {
    reject(({ events }) => events[121].boot = events[122].boot);
    reject(({ events }) => events[128].channels = []);
    reject(({ events }) => events[130].boot = events[129].boot);
    reject(({ events }) => events[137].channels = []);
    reject(({ audit }) => audit[0] = 134);
    reject(({ events }) => events[139].pendingSats = 1);
    reject(({ events }) => events[140].verified = false);
    reject(({ events }) => delete events[141].debit);
    reject(({ events }) => events[142].height = 115);
    reject(({ events }) => events[144].daemonStopped = false);
    reject(({ trial }) => trial.all_guests_powered_off = false);
    assert.throws(() => verifyDepth(original, false, fork), assert.AssertionError);
  }, { vm: true });
});
