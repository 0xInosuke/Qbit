// Neither contender completed directory sync. The only receipt must come
// from a new process that opened the confirmation and queried both nodes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  verifyArchive as verifyConcurrentArchive, verifyConcurrent, verifyConcurrentTrials, verifyCurrentConcurrentPair,
} from './verify-return-concurrent.mjs';
import { archivedTakeoverIds } from './verify-return-takeover.mjs';

function projectConcurrent(trial) {
  const { events } = trial ?? {};
  const controller = structuredClone(trial?.controller);
  assert.ok(Array.isArray(events) && Array.isArray(controller?.steps));
  const { race, coldRestart, steps, supervisor } = controller;
  verifyCurrentConcurrentPair(controller.source_sha256);
  assert.ok(Array.isArray(supervisor?.starts) && Array.isArray(race?.outcomes));
  const { starts } = supervisor;
  assert.equal(starts.length, 4);
  assert.equal(steps.length, 6);

  const writer = race.outcomes.indexOf('writer-interrupted');
  assert.ok(writer === 0 || writer === 1);
  const outcomes = ['writer-interrupted', 'peer-interrupted'];
  assert.deepEqual(race.outcomes, writer === 0 ? outcomes : outcomes.reverse());
  const { journalSha256 } = race;
  assert.deepEqual(coldRestart, {
    writer, peer: 1 - writer,
    checkpoints: ['after-replace-before-directory-sync', 'after-reuse-before-directory-sync'],
    stops: ['SIGSTOP', 'SIGSTOP'], signals: ['SIGKILL', 'SIGKILL'],
    locksHeld: [true, true], acknowledged: [false, false],
    outcome: 'reused', directorySynced: true, sameFile: true, journalSha256,
  });

  // Derive the final pair from the native shutdown boundary. The new
  // replies match the prior observations but occupy distinct event slots.
  const halt = events.findIndex(row => row?.id === 'C' && row.event === 'halt');
  assert.ok(halt >= 4, 'Missing final recovery reads');
  const reads = [halt - 2, halt - 1];
  assert.deepEqual(events[reads[0]], events[halt - 4], 'Miner changed during cold restart');
  assert.deepEqual(events[reads[1]], events[halt - 3], 'Wallet changed during cold restart');
  assert.deepEqual(starts.pop(), { mode: 'confirm-only', journalSha256, reads, exit: 0 });
  assert.deepEqual(steps.pop(), {
    reads, exit: 0, state: 'confirmed', beforeSha256: journalSha256, afterSha256: journalSha256,
  });

  // Check both interruptions before replaying the common publication,
  // contender observations and journal digest through the concurrency checks.
  for (const index of [0, 1]) {
    assert.equal(starts[index + 1]?.exit, -9);
    assert.equal(steps[index + 3]?.exit, -9);
    starts[index + 1].exit = 0;
    steps[index + 3].exit = 0;
  }
  delete controller.coldRestart;
  race.outcomes = writer === 0 ? ['published', 'reused'] : ['reused', 'published'];
  return { ...trial, controller, events: events.toSpliced(reads[0], 2) };
}

export function verifyCold(run, vm, fork) {
  return verifyConcurrent(projectConcurrent(run), vm, fork);
}

export function verifyColdTrials(read, suffix = '') {
  const ids = verifyConcurrentTrials(name => projectConcurrent(read(name)), suffix);
  // The common replay already covers all trials through dev.18.
  const all = [...ids, ...verifyConcurrentArchive(), ...archivedTakeoverIds()];
  assert.equal(new Set(all).size, all.length, 'Expected independent cold restart trials');
  return ids;
}

export function verifyArchive() {
  return verifyColdTrials(name => {
    const url = new URL(`../evidence/v0.12-dev.21/${name}.json`, import.meta.url);
    return JSON.parse(readFileSync(url));
  });
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two interrupted recoveries and a fresh confirmation without another write.');
}
