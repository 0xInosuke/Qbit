import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyArchive, verifyMixed, verifyMixedTrials } from '../lab/verify-return-mixed.mjs';

function read(name, version = 14) {
  const path = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const original = read('fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc'));
      verifyMixed(original, vm, fork);
      function reject(mutate) {
        const run = structuredClone(original);
        const { controller, events } = run;
        const { steps } = controller;
        const reply = (step, side) => events[steps[step].reads[side]];
        mutate(steps, reply, events, controller);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyMixed(run, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, vm);
    }
  }
}

test('a split view cannot advance the journal even with consistent hashes on later steps', () => {
  checkTrials(reject => {
    for (const state of ['pending', 'confirmed']) {
      reject((steps, reply, events, controller) => {
        const observed = reply(0, 0);
        const record = { ...controller.before, state };
        if (state === 'confirmed') Object.assign(record, { height: observed.height, blockHash: observed.tip });
        steps[0].afterSha256 = steps[1].beforeSha256 = journalHash(record);
        steps[0].state = state;
      });
    }
    reject(steps => steps[0].exit = 0);
    reject(steps => steps[1].exit = 75);
    reject(steps => steps[1].afterSha256 = steps[2].beforeSha256 = steps[0].beforeSha256);
    reject(steps => steps[2].afterSha256 = steps[1].afterSha256);
    reject(steps => steps.splice(1, 1));
    reject((steps, reply, events, controller) => controller.permissions = '0644');
    reject((steps, reply, events, controller) => delete controller.source_sha256['lab/mixed_controller.py']);
    reject((steps, reply, events, controller) => controller.before.txid = reply(0, 0).credit.txid);
  });
});

test('a retry must request both observations again, even if a wallet reply is byte-identical', () => {
  checkTrials(reject => {
    reject(steps => steps[0].reads[1] = steps[0].reads[0] + 1);
    reject(steps => steps[0].reads[0] = steps[1].reads[0]);
    reject(steps => steps[1].reads[0] = steps[0].reads[0]);
    reject(steps => steps[1].reads[1] = steps[0].reads[1]);
    reject(steps => steps[2].reads.reverse());
    for (const stage of [0, 1, 2]) {
      reject((steps, reply, events) => events.splice(steps[stage].reads[1], 1));
      reject((steps, reply, events) => events.splice(steps[stage].reads[1], 0, reply(stage, 1)));
      reject((steps, reply) => reply(stage, 1).wallet.pendingSats++);
    }
    reject((steps, reply, events) => {
      const send = events.find(row => row.event.startsWith('spend '));
      events.splice(steps[1].reads[1], 0, { ...send });
    });
  });
});

test('fresh wallet reads need the original payment, detached tip and replacement branch', () => {
  checkTrials((reject, vm) => {
    reject((steps, reply) => reply(0, 1).branch.orphan = reply(0, 1).branch.block103);
    reject((steps, reply) => reply(0, 1).chainwork = reply(0, 0).chainwork);
    reject((steps, reply) => reply(1, 0).index.returned.blockHash = reply(0, 0).tip);
    reject((steps, reply) => reply(1, 1).walletLocked = false);
    reject((steps, reply) => reply(1, 1).spend.signedDigest = reply(1, 1).credit.signedDigest);
    reject((steps, reply) => reply(2, 0).index.change.confirmations++);
    reject((steps, reply) => reply(2, 1).utxoHash = reply(1, 1).utxoHash);
    if (vm) reject((steps, reply) => reply(1, 1).boot = reply(1, 0).boot);
    // Matching alterations in all three copies must still fail native replay.
    reject((steps, reply, events) => {
      for (const row of events) {
        if (row.id === reply(0, 1).id && row.event === 'rolled-back') row.wallet.spendableSats++;
      }
    });
  });
});

test('mixed trials use independent native identities across both topologies and earlier recoveries', () => {
  const ids = verifyArchive();
  assert.deepEqual(ids, [...verifyMixedTrials(read, '-proc'), ...verifyMixedTrials(read, '-vm')]);
  assert.throws(() => verifyMixedTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-c-proc');
  const digest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-a-vm'), read('fork-c-proc', 13), read('single-proc', 12)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifyMixed(reused, false, 'C');
    assert.throws(() => verifyMixedTrials(name => name === 'fork-c-proc' ? reused : read(name)), /independent/);
  }
});
