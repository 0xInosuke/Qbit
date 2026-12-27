import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyConcurrent } from '../lab/verify-return-concurrent.mjs';
import { verifyArchive, verifyTakeover, verifyTakeoverTrials } from '../lab/verify-return-takeover.mjs';

function read(name, version = 20) {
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
        const { race, steps, supervisor: { starts }, takeover } = controller;
        const { writer, survivor } = takeover;
        mutate({ controller, events, race, steps, starts, takeover, writer, survivor });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyTakeover(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('either blocked worker may die holding the lock after replacement and before directory sync', () => {
  checkTrials((reject, { original, vm, fork }) => {
    const alternate = structuredClone(original);
    const ids = verifyTakeover(original, vm, fork);
    assert.deepEqual(original, alternate);
    const { takeover, race, steps, supervisor: { starts } } = alternate.controller;
    [takeover.writer, takeover.survivor] = [takeover.survivor, takeover.writer];
    race.outcomes.reverse();
    starts[1 + takeover.writer].exit = steps[3 + takeover.writer].exit = -9;
    starts[1 + takeover.survivor].exit = steps[3 + takeover.survivor].exit = 0;
    assert.deepEqual(verifyTakeover(alternate, vm, fork), ids);

    reject(({ controller }) => delete controller.takeover);
    reject(({ takeover }) => takeover.checkpoint = 'after-sync-before-ack');
    reject(({ takeover }) => takeover.stop = 'SIGTERM');
    reject(({ takeover }) => takeover.signal = 'SIGSTOP');
    reject(({ takeover }) => takeover.lockHeld = false);
    reject(({ takeover }) => takeover.acknowledged = true);
    reject(({ takeover }) => takeover.directorySynced = false);
    reject(({ takeover }) => takeover.directorySynced = 1);
    reject(({ takeover }) => takeover.extraWrite = true);
    reject(({ takeover, writer }) => takeover.writer = String(writer));
    reject(({ takeover, writer }) => takeover.survivor = writer);
    reject(({ race }) => race.outcomes.reverse());
    reject(({ race, writer }) => race.outcomes[writer] = 'published');
    reject(({ race, survivor }) => race.outcomes[survivor] = 'interrupted');
    reject(({ starts, writer }) => starts[1 + writer].exit = 0);
    reject(({ steps, writer }) => steps[3 + writer].exit = 0);
    reject(({ steps, starts, survivor }) => starts[1 + survivor].exit = steps[3 + survivor].exit = -9);
  });
});

test('the survivor must reuse the visible file and confirm the same native payment', () => {
  checkTrials(reject => {
    reject(({ race, writer }) => race.blocked = [writer]);
    reject(({ race }) => race.sameFile = false);
    reject(({ takeover, steps }) => takeover.journalSha256 = steps[3].beforeSha256);
    reject(({ steps, writer }) => steps[3 + writer].state = 'unknown');
    reject(({ steps, survivor }) => steps[3 + survivor].afterSha256 = steps[3 + survivor].beforeSha256);
    reject(({ takeover, race, steps }) => {
      takeover.journalSha256 = race.journalSha256 = steps[3].afterSha256 = steps[4].afterSha256 = '0'.repeat(64);
    });
    reject(({ steps, starts, survivor, race }) => {
      starts[1 + survivor].journalSha256 = steps[3 + survivor].beforeSha256 = race.journalSha256;
    });
    reject(({ steps, starts }) => starts[2].reads = steps[4].reads = starts[1].reads);
    reject(({ events, starts, survivor }) => events[starts[1 + survivor].reads[1]].walletLocked = false);
  });
});

test('ordinary concurrency accepts either complete source pair while takeover requires current scripts', () => {
  checkTrials((reject, { name, original, vm, fork }) => {
    const previous = read(name, 19);
    const ids = verifyConcurrent(previous, vm, fork);
    assert.throws(() => verifyConcurrent(original, vm, fork), assert.AssertionError);
    assert.throws(() => verifyTakeover(previous, vm, fork), assert.AssertionError);
    const archived = previous.controller.source_sha256;
    const current = original.controller.source_sha256;
    for (const path of ['lab/payment_concurrent.py', 'lab/concurrent_trial.py']) {
      const mixed = structuredClone(previous);
      mixed.controller.source_sha256[path] = current[path];
      assert.throws(() => verifyConcurrent(mixed, vm, fork), assert.AssertionError);
      reject(({ controller }) => controller.source_sha256[path] = archived[path]);
    }
    reject(({ controller }) => controller.source_sha256 = archived);
    previous.controller.source_sha256 = current;
    assert.deepEqual(verifyConcurrent(previous, vm, fork), ids);
    assert.throws(() => verifyTakeover(previous, vm, fork), assert.AssertionError);
  });
});

test('takeover identities must be fresh across forks, topologies and earlier recoveries', () => {
  assert.deepEqual(verifyArchive(), [...verifyTakeoverTrials(read, '-proc'), ...verifyTakeoverTrials(read, '-vm')]);
  assert.throws(() => verifyTakeoverTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyTakeover(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyTakeover(trial, true, 'A'), assert.AssertionError);
  const creditDigest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-c-vm', 19), read('fork-c-proc', 18)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(creditDigest(trial), creditDigest(donor)));
    verifyTakeover(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyTakeoverTrials(modified), /independent/);
  }
});
