import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyInterrupted } from '../lab/verify-return-interrupted.mjs';
import { verifyArchive, verifySupervisor, verifySupervisorTrials } from '../lab/verify-return-supervisor.mjs';

function read(name, version = 17) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      const original = read(name);
      verifySupervisor(original, vm, fork);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { supervisor, interruption, steps } = controller;
        const [first, recovery] = supervisor.starts;
        mutate({ trial, controller, events, supervisor, interruption, steps, first, recovery });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifySupervisor(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('a killed observer cannot stand in for a killed payment supervisor', () => {
  checkTrials((reject, { name, original, vm, fork }) => {
    const previous = read(name, 16);
    verifyInterrupted(previous, vm, fork);
    assert.throws(() => verifySupervisor(previous, vm, fork), assert.AssertionError);
    assert.throws(() => verifyInterrupted(original, vm, fork), assert.AssertionError);
    reject(({ controller }) => controller.source_sha256 = previous.controller.source_sha256);
    reject(({ controller }) => delete controller.source_sha256['lab/payment_supervisor.py']);
    reject(({ controller }) => controller.source_sha256['lab/supervisor_trial.py'] =
      previous.controller.source_sha256['lab/interrupted_trial.py']);
    reject(({ controller }) => delete controller.supervisor);
    reject(({ supervisor }) => supervisor.target = 'observer');
    reject(({ interruption }) => interruption.signal = 'SIGTERM');
    reject(({ first }) => first.exit = 0);
    reject(({ recovery }) => recovery.exit = -9);
    reject(({ supervisor }) => supervisor.starts.reverse());
    reject(({ supervisor, recovery }) => supervisor.starts.push(recovery));
  });
});

test('only the unresolved on-disk intent can cross the supervisor restart', () => {
  checkTrials(reject => {
    reject(({ recovery }) => recovery.mode = 'start');
    reject(({ first }) => first.mode = 'recover');
    reject(({ recovery, steps }) => recovery.journalSha256 = steps[3].afterSha256);
    reject(({ first, recovery, steps }) => {
      first.journalSha256 = recovery.journalSha256 = steps[3].afterSha256;
      steps[2].afterSha256 = steps[3].beforeSha256 = recovery.journalSha256;
    });
    reject(({ controller }) => controller.permissions = '0644');
    reject(({ steps }) => steps[2].state = 'confirmed');
    reject(({ events, recovery, interruption }) => recovery.cachedReply = events[interruption.discarded]);
    reject(({ supervisor }) => supervisor.submit = true);
  });
});

test('recovery cannot substitute the withheld wallet reply, a routine audit or the previous miner read', () => {
  checkTrials((reject, { fork }) => {
    reject(({ first }) => first.reads.pop());
    reject(({ first, interruption }) => first.reads.push(interruption.discarded));
    reject(({ recovery, first }) => recovery.reads[0] = first.reads.at(-1));
    reject(({ recovery, interruption }) => recovery.reads[1] = interruption.discarded);
    reject(({ recovery, steps, interruption }) => recovery.reads[1] = steps[3].reads[1] = interruption.discarded);
    reject(({ recovery, steps }) => recovery.reads[1] = --steps[3].reads[1]);
    reject(({ recovery, steps }) => recovery.reads[0] = steps[3].reads[0] = steps[2].reads[0]);
    reject(({ events, recovery }) => events[recovery.reads[0]].index.readBlocks = 1);
    reject(({ events, recovery }) => events[recovery.reads[1]].id = fork);
    reject(({ events, recovery }) => events[recovery.reads[1]].walletLocked = false);
    reject(({ events }) => {
      const send = events.find(row => row.event.startsWith('spend '));
      events.splice(events.indexOf(send), 0, send);
    });
  });
});

test('supervisor trials require fresh payments across forks, topologies and earlier releases', () => {
  const ids = verifyArchive();
  assert.deepEqual(ids, [...verifySupervisorTrials(read, '-proc'), ...verifySupervisorTrials(read, '-vm')]);
  assert.throws(() => verifySupervisorTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifySupervisor(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifySupervisor(trial, true, 'A'), assert.AssertionError);
  const digest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-c-proc', 16), read('fork-a-vm', 15), read('fork-c-vm', 14)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifySupervisor(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifySupervisorTrials(modified), /independent/);
  }
});
