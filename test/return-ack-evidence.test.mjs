import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyAck, verifyAckTrials, verifyArchive } from '../lab/verify-return-ack.mjs';
import { verifySupervisor } from '../lab/verify-return-supervisor.mjs';

function read(name, version = 18) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function checkTrials(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      const original = read(name);
      const snapshot = structuredClone(original);
      verifyAck(original, vm, fork);
      assert.deepEqual(original, snapshot);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { supervisor, commit, steps } = controller;
        const [, writer, reader] = supervisor.starts;
        mutate({ controller, events, commit, steps, writer, reader });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyAck(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('the post-sync interruption must precede any success reply', () => {
  checkTrials((reject, { name, original, vm, fork }) => {
    const previous = read(name, 17);
    verifySupervisor(previous, vm, fork);
    assert.throws(() => verifyAck(previous, vm, fork), assert.AssertionError);
    assert.throws(() => verifySupervisor(original, vm, fork), assert.AssertionError);
    reject(({ controller }) => delete controller.source_sha256['lab/ack_trial.py']);
    reject(({ controller }) => controller.source_sha256['lab/payment_ack.py'] = '0'.repeat(64));
    reject(({ controller }) => delete controller.commit);
    reject(({ commit }) => commit.checkpoint = 'before-sync');
    reject(({ commit }) => commit.stop = 'SIGKILL');
    reject(({ commit }) => commit.signal = 'SIGTERM');
    reject(({ commit }) => commit.acknowledged = true);
    reject(({ commit }) => commit.acknowledged = 0);
    reject(({ writer, steps }) => writer.exit = steps[3].exit = 0);
    reject(({ reader, steps }) => reader.exit = steps[4].exit = -9);
  });
});

test('the writer and the restarted supervisor share exactly one confirmed record', () => {
  checkTrials(reject => {
    reject(({ steps }) => steps.pop());
    reject(({ controller }) => controller.supervisor.starts.pop());
    reject(({ commit }) => commit.unchangedOnReplay = false);
    reject(({ commit }) => commit.unchangedOnReplay = 1);
    reject(({ commit }) => commit.writeAgain = true);
    reject(({ reader }) => reader.mode = 'start');
    reject(({ writer, reader }) => writer.journalSha256 = reader.journalSha256);
    reject(({ steps }) => steps[3].state = 'unknown');
    reject(({ steps }) => steps[4].afterSha256 = steps[3].beforeSha256);
    reject(({ steps, reader, writer, commit }) => {
      const old = writer.journalSha256;
      steps[3].afterSha256 = steps[4].beforeSha256 = steps[4].afterSha256 = old;
      reader.journalSha256 = commit.journalSha256 = old;
    });
  });
});

test('an unchanged tip still requires distinct live miner and wallet reads after the write', () => {
  checkTrials(reject => {
    reject(({ writer, reader }) => reader.reads = writer.reads);
    reject(({ steps, reader, writer }) => reader.reads[0] = steps[4].reads[0] = writer.reads[0]);
    reject(({ steps, reader, writer }) => reader.reads[1] = steps[4].reads[1] = writer.reads[1]);
    reject(({ steps, reader, controller }) => reader.reads[1] = steps[4].reads[1] = controller.interruption.discarded);
    reject(({ reader, events }) => events[reader.reads[0]].index.readBlocks = 1);
    reject(({ reader, events }) => events[reader.reads[1]].walletLocked = false);
    reject(({ reader, events }) => events[reader.reads[1]].utxoHash = events[29].utxoHash);
    reject(({ reader, events }) => reader.cachedReply = events[reader.reads[1]]);
    reject(({ reader, events }) => events.splice(reader.reads[0], 2));
    reject(({ reader, events }) => {
      const payment = events.find(row => row.event.startsWith('spend '));
      events.splice(reader.reads[0], 0, payment);
    });
  });
});

test('acknowledgment trials keep separate identities across topologies and earlier archives', () => {
  assert.deepEqual(verifyArchive(), [...verifyAckTrials(read, '-proc'), ...verifyAckTrials(read, '-vm')]);
  assert.throws(() => verifyAckTrials(read, '-other'), assert.AssertionError);
  const trial = read('fork-a-proc');
  assert.throws(() => verifyAck(trial, false, 'C'), assert.AssertionError);
  assert.throws(() => verifyAck(trial, true, 'A'), assert.AssertionError);
  const creditDigest = run => run.events.find(row => row.credit).credit.signedDigest;
  for (const donor of [read('fork-c-vm'), read('fork-c-vm', 17), read('fork-a-proc', 16)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(creditDigest(trial), creditDigest(donor)));
    verifyAck(reused, false, 'A');
    const modified = name => name === 'fork-a-proc' ? reused : read(name);
    assert.throws(() => verifyAckTrials(modified), /independent/);
  }
});
