import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyBounded, verifyBoundedTrials } from '../lab/verify-return-bounded.mjs';
import { journalHash } from '../lab/verify-return-controller.mjs';

function read(name, version = 15) {
  const path = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const original = read('fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc'));
      verifyBounded(original, vm, fork);
      function reject(mutate) {
        const run = structuredClone(original);
        const { controller, events } = run;
        const { steps } = controller;
        const miner = stage => events[steps[stage].reads[0]];
        const wallet = stage => events[steps[stage].reads[1]];
        mutate({ controller, events, steps, miner, wallet });
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyBounded(run, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, vm);
    }
  }
}

test('neither split pair can write the journal, even when the wallet already sees the final payment', () => {
  checkTrials(reject => {
    for (const stage of [0, 1]) {
      for (const state of ['pending', 'confirmed']) {
        reject(({ controller, steps, miner, wallet }) => {
          const { tip, height } = stage === 0 ? miner(0) : wallet(1);
          const record = { ...controller.before, state };
          if (state === 'confirmed') Object.assign(record, { blockHash: tip, height });
          steps[stage].state = state;
          steps[stage].afterSha256 = steps[stage + 1].beforeSha256 = journalHash(record);
        });
      }
    }
    reject(({ steps }) => steps[0].exit = 76);
    reject(({ steps }) => steps[1].exit = 75);
    reject(({ steps }) => steps[2].afterSha256 = steps[2].beforeSha256);
    reject(({ steps }) => steps.splice(2, 0, structuredClone(steps[1])));
    reject(({ steps }) => steps.pop());
  });
});

test('the retry spans mining and a separate pair must read both nodes after deferral', () => {
  checkTrials(reject => {
    reject(({ steps }) => steps[2].reads[1] = steps[1].reads[1]);
    reject(({ steps }) => steps[2].reads[0] = steps[1].reads[0]);
    reject(({ steps }) => steps[1].reads[1] = steps[2].reads[1]);
    reject(({ steps }) => steps[1].reads.reverse());
    reject(({ steps, events }) => {
      const remine = events.findIndex(row => row.event === 'remine');
      const [wallet] = events.splice(steps[1].reads[1], 1);
      events.splice(remine, 0, wallet);
      steps[1].reads[1] = remine;
    });
    for (const { stage, event } of [{ stage: 0, event: 'rolled-back' }, { stage: 1, event: 'reconfirmed' }]) {
      reject(({ steps, events, wallet }) => {
        const audit = events.findIndex((row, i) => i !== steps[stage].reads[1] &&
          row.id === wallet(stage).id && row.event === event);
        steps[stage].reads[1] = audit;
      });
    }
    for (const stage of [0, 1, 2]) {
      reject(({ steps, events }) => events.splice(steps[stage].reads[1], 1));
      reject(({ steps, events, wallet }) => events.splice(steps[stage].reads[1], 0, wallet(stage)));
    }
    reject(({ events, steps }) => {
      const payment = events.find(row => row.event.startsWith('spend '));
      events.splice(steps[1].reads[1], 0, { ...payment });
    });
  });
});

test('all three read pairs are bound to the original wallet, native branch and observer sources', () => {
  checkTrials((reject, vm) => {
    reject(({ controller }) => delete controller.source_sha256['lab/bounded_controller.py']);
    reject(({ controller }) => controller.source_sha256['lab/bounded_trial.py'] =
      controller.source_sha256['lab/mixed_trial.py']);
    reject(({ controller }) => controller.permissions = '0644');
    reject(({ controller, miner }) => controller.before.signedDigest = miner(0).credit.signedDigest);
    reject(({ wallet }) => wallet(0).branch.orphan = wallet(0).branch.block103);
    reject(({ miner }) => miner(1).index.returned.confirmations++);
    reject(({ wallet }) => wallet(1).walletLocked = false);
    reject(({ wallet }) => wallet(1).spend.signedDigest = wallet(1).credit.signedDigest);
    reject(({ wallet }) => wallet(1).branch.block104 = wallet(1).tip);
    reject(({ miner }) => miner(2).index.change.blockHash = miner(0).tip);
    reject(({ wallet }) => wallet(2).utxoHash = wallet(0).utxoHash);
    if (vm) reject(({ wallet, miner }) => wallet(2).boot = miner(2).boot);
    // Alter all copies consistently to exercise the underlying ledger replay.
    reject(({ events, wallet }) => {
      for (const row of events) {
        if (row.id === wallet(2).id && row.event === 'reconfirmed') row.wallet.spendableSats++;
      }
    });
  });
});

test('bounded trials require fresh signed payments across topologies and prior versions', () => {
  const ids = verifyArchive();
  assert.deepEqual(ids, [...verifyBoundedTrials(read, '-proc'), ...verifyBoundedTrials(read, '-vm')]);
  assert.throws(() => verifyBoundedTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-c-proc');
  const digest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-a-vm'), read('fork-c-proc', 14), read('fork-a-vm', 13)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifyBounded(reused, false, 'C');
    assert.throws(() => verifyBoundedTrials(name => name === 'fork-c-proc' ? reused : read(name)), /independent/);
  }
});
