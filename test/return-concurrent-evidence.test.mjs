import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyAck } from '../lab/verify-return-ack.mjs';
import { verifyArchive, verifyConcurrent, verifyConcurrentTrials } from '../lab/verify-return-concurrent.mjs';
import { verifySupervisor } from '../lab/verify-return-supervisor.mjs';

function read(name, version = 19) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      const original = read(name);
      const snapshot = structuredClone(original);
      verifyConcurrent(original, vm, fork);
      assert.deepEqual(original, snapshot);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { supervisor, race, steps } = controller;
        const [, first, second] = supervisor.starts;
        mutate({ controller, events, race, steps, first, second });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyConcurrent(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('both recoveries must block and either may publish the single shared confirmation', () => {
  checkTrials((reject, { original, vm, fork }) => {
    const alternate = structuredClone(original);
    alternate.controller.race.outcomes.reverse();
    assert.deepEqual(verifyConcurrent(alternate, vm, fork), verifyConcurrent(original, vm, fork));
    reject(({ controller }) => delete controller.race);
    for (const blocked of [[0], [0, 0], [0, true], [0, 1, 2]]) {
      reject(({ race }) => race.blocked = blocked);
    }
    for (const outcomes of [['published', 'published'], ['reused', 'reused'], ['published'], ['retry', 'published']]) {
      reject(({ race }) => race.outcomes = outcomes);
    }
    reject(({ race }) => race.sameFile = false);
    reject(({ race }) => race.sameFile = 1);
    reject(({ race }) => race.extraWrite = true);
    reject(({ race, first }) => race.journalSha256 = first.journalSha256);
    reject(({ controller }) => controller.commit = {});
    for (const path of ['lab/payment_ack.py', 'lab/payment_concurrent.py', 'lab/concurrent_trial.py']) {
      reject(({ controller }) => controller.source_sha256[path] = '0'.repeat(64));
    }
    reject(({ controller }) => controller.source_sha256['lab/ack_trial.py'] = 'f'.repeat(64));
  });
});

test('a sequential recovery of an existing confirmation cannot count as a second contender', () => {
  checkTrials((reject, { name, original, vm, fork }) => {
    for (const [version, verify] of [[17, verifySupervisor], [18, verifyAck]]) {
      const previous = read(name, version);
      verify(previous, vm, fork);
      assert.throws(() => verifyConcurrent(previous, vm, fork), assert.AssertionError);
      assert.throws(() => verify(original, vm, fork), assert.AssertionError);
    }
    reject(({ controller }) => controller.supervisor.starts.pop());
    reject(({ steps }) => steps.pop());
    reject(({ steps, first }) => first.exit = steps[3].exit = -9);
    reject(({ steps, second }) => second.exit = steps[4].exit = 75);
    reject(({ first }) => first.mode = 'start');
    reject(({ second, steps, race }) => second.journalSha256 = steps[4].beforeSha256 = race.journalSha256);
    reject(({ steps }) => steps[3].state = 'unknown');
    reject(({ steps }) => steps[4].afterSha256 = steps[4].beforeSha256);
    reject(({ race, steps }) => race.journalSha256 = steps[3].afterSha256 = steps[4].afterSha256 = '0'.repeat(64));
  });
});

test('each contender must obtain its own miner and wallet responses at the same tip', () => {
  checkTrials(reject => {
    reject(({ steps, first, second }) => second.reads = steps[4].reads = first.reads);
    reject(({ steps, first, second }) => second.reads[0] = steps[4].reads[0] = first.reads[0]);
    reject(({ steps, first, second }) => second.reads[1] = steps[4].reads[1] = first.reads[1]);
    reject(({ steps, first }) => first.reads[1] = --steps[3].reads[1]);
    reject(({ steps, second, controller }) => second.reads[1] = steps[4].reads[1] = controller.interruption.discarded);
    reject(({ events, second }) => events[second.reads[0]].index.readBlocks = 1);
    reject(({ events, second }) => events[second.reads[1]].walletLocked = false);
    reject(({ events, second }) => events[second.reads[1]].utxoHash = events[29].utxoHash);
    reject(({ events, second }) => events.splice(second.reads[0], 2));
    reject(({ events, second }) => {
      const payment = events.find(row => row.event.startsWith('spend '));
      events.splice(second.reads[0], 0, payment);
    });
  });
});

test('concurrent recoveries require fresh identities across forks, topologies and earlier archives', () => {
  assert.deepEqual(verifyArchive(), [...verifyConcurrentTrials(read, '-proc'), ...verifyConcurrentTrials(read, '-vm')]);
  assert.throws(() => verifyConcurrentTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyConcurrent(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyConcurrent(trial, true, 'A'), assert.AssertionError);
  const creditDigest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-c-proc', 18), read('fork-a-vm', 17), read('fork-a-proc', 16)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(creditDigest(trial), creditDigest(donor)));
    verifyConcurrent(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyConcurrentTrials(modified), /independent/);
  }
});
