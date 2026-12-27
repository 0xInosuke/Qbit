import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyArchive, verifyRollback, verifyRollbackTrials } from '../lab/verify-return-rollback.mjs';

function read(name, version = 'v0.12-dev.13') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const original = read('fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc'));
      verifyRollback(original, vm, fork);
      function reject(mutate) {
        const run = structuredClone(original);
        const row = (event, id = 'B') => run.events.find(r => r.event === event && r.id === id);
        mutate(run.controller, run.controller.steps, row, run.events);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyRollback(run, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, fork, vm);
    }
  }
}

test('the controller must reopen the exact pending journal without either stale block field', () => {
  checkTrials(reject => {
    for (const keep of ['height', 'blockHash', 'both']) {
      reject((controller, steps, row) => {
        const old = row('first-confirmed');
        const stale = { ...controller.before, state: 'pending' };
        if (keep !== 'height') stale.blockHash = old.tip;
        if (keep !== 'blockHash') stale.height = old.height;
        steps[1].afterSha256 = steps[2].beforeSha256 = journalHash(stale);
      });
    }
    reject((c, steps) => steps[1].beforeSha256 = steps[0].beforeSha256);
    reject((c, steps) => steps[2].beforeSha256 = steps[0].afterSha256);
    reject((c, steps) => steps[2].afterSha256 = steps[0].afterSha256);
    reject((c, steps) => steps[1].state = 'confirmed');
    reject((c, steps) => steps[1].exit = 0);
    reject((c, steps) => steps[2].exit = 'SIGKILL');
    reject((c, steps) => steps.splice(1, 1));
  });
});

test('the initial intent and each fresh read must belong to the original return', () => {
  checkTrials((reject, fork) => {
    reject(c => c.permissions = '0644');
    reject(c => delete c.source_sha256['lab/rollback_controller.py']);
    reject(c => c.source_sha256['lab/rollback_trial.py'] = c.source_sha256['lab/controller_trial.py']);
    reject((c, steps, row) => {
      c.before.signedDigest = row('first-confirmed').credit.signedDigest;
      steps[0].beforeSha256 = journalHash(c.before);
    });
    reject((c, steps) => steps[0].reads.reverse());
    reject((c, steps) => steps[1].reads[1] = fork + '.rolled-back');
    reject((c, steps) => steps[2].reads[0] = steps[0].reads[0]);
    reject((c, steps) => steps[2].reads.unshift('C.retry-without-reply'));
    reject((c, steps, row, events) => {
      const send = events.find(r => r.event.startsWith('spend '));
      events.splice(events.indexOf(row('remine')), 0, { ...send });
    });
  });
});

test('a displaced confirmation needs matching branch work, outputs and wallet observations', () => {
  checkTrials((reject, fork, vm) => {
    const online = fork === 'A' ? 'C' : 'A';
    reject((c, steps, row) => row('rolled-back').chainwork = row('first-confirmed').chainwork);
    reject((c, steps, row) => row('rolled-back').branch.orphan = row('rolled-back').branch.block103);
    reject((c, steps, row) => row('rolled-back').index.returned.blockHash = row('first-confirmed').tip);
    reject((c, steps, row) => row('rolled-back').index.change.height = 103);
    reject((c, steps, row) => row('rolled-back', online).wallet.pendingSats = 0);
    reject((c, steps, row) => row('reconfirmed', online).spend.signedDigest = row('reconfirmed').credit.signedDigest);
    reject((c, steps, row) => row('reconfirmed').index.change.confirmations++);
    reject((c, steps, row) => row('reconfirmed', online).utxoHash = row('rolled-back').utxoHash);
    if (vm) reject((c, steps, row) => row('reconfirmed', online).boot = row('reconfirmed').boot);
  });
});

test('process and guest trials remain independent of prior forks and earlier recovery records', () => {
  const processes = verifyRollbackTrials(read, '-proc');
  const guests = verifyRollbackTrials(read, '-vm');
  assert.deepEqual(verifyArchive(), [...processes, ...guests]);
  assert.throws(() => verifyRollbackTrials(read, '-unknown'), assert.AssertionError);
  const trial = read('fork-c-proc');
  const digest = run => run.events.find(r => r.credit).credit.signedDigest;
  for (const donor of [
    read('fork-a-vm'), read('fork-c-proc', 'v0.11-dev.24'),
    read('single-proc', 'v0.12-dev.12'), read('double-proc-prior', 'v0.12-dev.12'),
  ]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifyRollback(reused, false, 'C');
    assert.throws(() => verifyRollbackTrials(name => name === 'fork-c-proc' ? reused : read(name)), /independent/);
  }
});
