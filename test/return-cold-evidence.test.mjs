import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyCold, verifyColdTrials } from '../lab/verify-return-cold.mjs';
import { verifyConcurrent, verifyCurrentConcurrentPair } from '../lab/verify-return-concurrent.mjs';
import { verifyTakeover } from '../lab/verify-return-takeover.mjs';

function read(name, version = 21) {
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
        const { coldRestart: cold, race, steps, supervisor: { starts } } = controller;
        mutate({ controller, events, cold, race, steps, starts });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyCold(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { original, name, vm, fork });
    }
  }
}

test('both interrupted contenders must die with an exclusive lock and no receipt in either order', () => {
  checkTrials((reject, { original, vm, fork }) => {
    const alternate = structuredClone(original);
    const ids = verifyCold(original, vm, fork);
    assert.deepEqual(original, alternate);
    const { coldRestart: cold, race } = alternate.controller;
    race.outcomes.reverse();
    [cold.writer, cold.peer] = [cold.peer, cold.writer];
    assert.deepEqual(verifyCold(alternate, vm, fork), ids);

    reject(({ controller }) => delete controller.coldRestart);
    reject(({ controller }) => controller.takeover = {});
    reject(({ cold }) => cold.checkpoints.reverse());
    reject(({ cold }) => cold.writer = String(cold.writer));
    reject(({ cold }) => cold.peer = cold.writer);
    reject(({ race }) => race.outcomes.reverse());
    reject(({ race }) => race.blocked.pop());
    for (const i of [0, 1]) {
      reject(({ cold }) => cold.locksHeld[i] = false);
      reject(({ cold }) => cold.acknowledged[i] = true);
      reject(({ cold }) => cold.stops[i] = 'SIGTERM');
      reject(({ cold }) => cold.signals[i] = 'SIGSTOP');
      reject(({ starts }) => starts[1 + i].exit = 0);
      reject(({ steps }) => steps[3 + i].exit = 0);
      reject(({ race }) => race.outcomes[i] = 'reused');
    }
  });
});

test('the cold restart requires two new observations after both interrupted lookups', () => {
  checkTrials(reject => {
    reject(({ events }) => events.splice(41, 2));
    reject(({ events }) => events.splice(41, 0, events[39], events[40]));
    reject(({ events }) => [events[41], events[42]] = [events[42], events[41]]);
    reject(({ events }) => events[41].index.readBlocks = 1);
    reject(({ events }) => events[42].walletLocked = false);
    reject(({ events }) => events[42].tip = events[29].tip);
    reject(({ events }) => events[41].utxoHash = events[42].utxoHash = '1'.repeat(64));
    reject(({ events }) => events[41].spend.amountSats++);
    reject(({ starts }) => starts[3].reads.pop());
    reject(({ steps }) => steps[5].reads.reverse());
    for (const prior of [1, 2]) {
      reject(({ starts, steps }) => starts[3].reads = steps[5].reads = starts[prior].reads);
    }
  });
});

test('the new process must sync the existing confirmation without a new publication', () => {
  checkTrials(reject => {
    reject(({ cold }) => cold.directorySynced = false);
    reject(({ cold }) => cold.directorySynced = 1);
    reject(({ cold }) => cold.outcome = 'published');
    reject(({ cold }) => cold.extraWrite = true);
    reject(({ cold }) => cold.sameFile = false);
    reject(({ race }) => race.sameFile = false);
    reject(({ starts }) => starts[3].mode = 'recover');
    reject(({ starts }) => starts[3].exit = -9);
    reject(({ steps }) => steps[5].exit = -9);
    reject(({ starts, steps }) => starts[3].journalSha256 = steps[5].beforeSha256 = steps[3].beforeSha256);
    reject(({ steps }) => steps[5].afterSha256 = steps[3].beforeSha256);
    reject(({ cold }) => cold.journalSha256 = '0'.repeat(64));
    reject(({ race, cold, starts, steps }) => {
      const wrong = 'f'.repeat(64);
      race.journalSha256 = cold.journalSha256 = starts[3].journalSha256 = wrong;
      steps[5].beforeSha256 = steps[3].afterSha256 = steps[4].afterSha256 = steps[5].afterSha256 = wrong;
    });
  });
});

test('only matching script revisions can replay each step in the recovery history', () => {
  checkTrials((reject, { original, name, vm, fork }) => {
    const ordinary = read(name, 19);
    const takeover = read(name, 20);
    const latest = original.controller.source_sha256;
    verifyCurrentConcurrentPair(latest);
    for (const earlier of [ordinary, takeover]) {
      const archived = earlier.controller.source_sha256;
      assert.throws(() => verifyCurrentConcurrentPair(archived), assert.AssertionError);
      assert.throws(() => verifyCold(earlier, vm, fork), assert.AssertionError);
      reject(({ controller }) => controller.source_sha256 = archived);
      for (const path of ['lab/payment_concurrent.py', 'lab/concurrent_trial.py']) {
        reject(({ controller }) => controller.source_sha256[path] = archived[path]);
        const mixed = structuredClone(earlier);
        mixed.controller.source_sha256[path] = latest[path];
        const verify = earlier === ordinary ? verifyConcurrent : verifyTakeover;
        assert.throws(() => verify(mixed, vm, fork), assert.AssertionError);
      }
    }
    const old = structuredClone(takeover);
    old.controller.source_sha256 = ordinary.controller.source_sha256;
    assert.throws(() => verifyTakeover(old, vm, fork), assert.AssertionError);
    for (const [trial, verify] of [[ordinary, verifyConcurrent], [takeover, verifyTakeover]]) {
      assert.throws(() => verify(original, vm, fork), assert.AssertionError);
      const ids = verify(trial, vm, fork);
      trial.controller.source_sha256 = latest;
      assert.deepEqual(verify(trial, vm, fork), ids);
    }
  });
});

test('cold restart identities must be fresh across forks, topologies and prior controls', () => {
  assert.deepEqual(verifyArchive(), [...verifyColdTrials(read, '-proc'), ...verifyColdTrials(read, '-vm')]);
  assert.throws(() => verifyColdTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyCold(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyCold(trial, true, 'A'), assert.AssertionError);
  const creditDigest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-c-proc', 20), read('ordinary-a-proc', 20), read('fork-a-vm', 19)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(creditDigest(trial), creditDigest(donor)));
    verifyCold(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyColdTrials(modified), /independent/);
  }
});
