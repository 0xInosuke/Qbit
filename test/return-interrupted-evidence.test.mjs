import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyInterrupted, verifyInterruptedTrials } from '../lab/verify-return-interrupted.mjs';

function read(name, version = 16) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const original = read('fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc'));
      verifyInterrupted(original, vm, fork);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { interruption, steps } = controller;
        const [, retry, stopped, resumed] = steps;
        mutate({ trial, controller, events, interruption, steps, retry, stopped, resumed });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyInterrupted(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, fork, vm);
    }
  }
}

test('the killed observer leaves the original intent unresolved after only the miner read', () => {
  checkTrials((reject, fork) => {
    reject(({ interruption }) => interruption.signal = 'SIGTERM');
    reject(({ interruption }) => interruption.checkpoint = 'before-miner-reply');
    reject(({ interruption }) => interruption.wallet = fork);
    reject(({ stopped }) => stopped.exit = 0);
    reject(({ stopped, interruption }) => stopped.reads.push(interruption.discarded));
    reject(({ stopped, resumed }) => {
      stopped.state = 'confirmed';
      stopped.afterSha256 = resumed.beforeSha256 = resumed.afterSha256;
    });
    reject(({ stopped, resumed }) => stopped.beforeSha256 = resumed.afterSha256);
    reject(({ steps }) => steps.splice(2, 1));
    reject(({ steps, stopped }) => steps.splice(2, 0, stopped));
    reject(({ controller }) => delete controller.source_sha256['lab/interrupted_trial.py']);
    reject(({ controller }) => controller.source_sha256['lab/bounded_trial.py'] =
      controller.source_sha256['lab/interrupted_trial.py']);
  });
});

test('the observer must read both nodes again despite a byte-identical wallet reply', () => {
  checkTrials(reject => {
    reject(({ stopped, resumed }) => resumed.reads[0] = stopped.reads[0]);
    reject(({ interruption, resumed }) => resumed.reads[1] = interruption.discarded);
    reject(({ retry, resumed }) => resumed.reads[1] = retry.reads[1]);
    reject(({ stopped, resumed }) => stopped.reads[0] = resumed.reads[0]);
    reject(({ interruption, resumed }) => interruption.discarded = resumed.reads[1]);
    reject(({ events, stopped }) => events.splice(stopped.reads[0], 2));
    reject(({ events, interruption }) => events.splice(interruption.discarded, 1));
    reject(({ events, resumed }) => {
      const payment = events.find(row => row.event.startsWith('spend '));
      events.splice(resumed.reads[0], 0, payment);
      resumed.reads[1]++;
    });
  });
});

test('a fresh miner query at the same tip reads no additional blocks', () => {
  const index = 'lab/spend-index.mjs';
  const legacy = read('fork-a-proc', 15).source_sha256[index];
  checkTrials(reject => {
    reject(({ trial }) => trial.source_sha256[index] = legacy);
    reject(({ trial }) => delete trial.source_sha256[index]);
    reject(({ events, stopped }) => events[stopped.reads[0]].index.readBlocks = 0);
    reject(({ events, resumed }) => events[resumed.reads[0]].index.readBlocks = 1);
    reject(({ events, stopped, resumed }) => {
      events[stopped.reads[0]].index.readBlocks = 0;
      events[resumed.reads[0]].index.readBlocks = 1;
    });
  });
});

test('the discarded observations and the new pair must agree with the native ledger', () => {
  checkTrials((reject, fork, vm) => {
    reject(({ events, stopped }) => events[stopped.reads[0]].index.returned.confirmations++);
    reject(({ events, interruption }) => events[interruption.discarded].id = fork);
    reject(({ events, interruption }) => events[interruption.discarded].walletLocked = false);
    reject(({ events, resumed }) => events[resumed.reads[0]].txReceivedBytes++);
    reject(({ events, resumed }) => events[resumed.reads[1]].wallet.spendableSats++);
    if (vm) reject(({ events, interruption }) => events[interruption.discarded].boot = events[0].boot);
    reject(({ events }) => {
      for (const row of events) {
        if (row.id === 'B' && row.event === 'reconfirmed') row.index.change.confirmations++;
      }
    });
  });
});

test('both wallet roles need independent runs across processes, guests and earlier releases', () => {
  const ids = verifyArchive();
  assert.deepEqual(ids, [...verifyInterruptedTrials(read, '-proc'), ...verifyInterruptedTrials(read, '-vm')]);
  assert.throws(() => verifyInterruptedTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyInterrupted(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyInterrupted(trial, true, 'A'), assert.AssertionError);
  const digest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-a-proc', 15), read('fork-c-vm', 14)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifyInterrupted(reused, false, 'A');
    assert.throws(() => verifyInterruptedTrials(name => name === 'fork-a-proc' ? reused : read(name)), /independent/);
  }
});
