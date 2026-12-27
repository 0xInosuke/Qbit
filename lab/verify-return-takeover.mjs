// The replacement is visible when the writer dies. Only the surviving
// contender can sync the directory and acknowledge the confirmation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  hasArchivedTakeoverPair, verifyArchive as verifyConcurrentArchive, verifyConcurrent,
  verifyConcurrentTrials, verifyCurrentConcurrentPair,
} from './verify-return-concurrent.mjs';

function projectConcurrent(trial) {
  const controller = structuredClone(trial?.controller);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { race, steps, supervisor, takeover } = controller;
  if (!hasArchivedTakeoverPair(controller.source_sha256)) verifyCurrentConcurrentPair(controller.source_sha256);

  // Derive the roles from the exits, independently of the recorded checkpoint.
  const writer = supervisor.starts[1]?.exit === -9 ? 0 : 1;
  const start = supervisor.starts[writer + 1];
  const step = steps[writer + 3];
  assert.equal(start?.exit, -9);
  assert.equal(step?.exit, -9);
  assert.deepEqual(race?.outcomes, writer === 0 ? ['interrupted', 'reused'] : ['reused', 'interrupted']);
  assert.deepEqual(takeover, {
    checkpoint: 'after-replace-before-directory-sync', writer, survivor: 1 - writer,
    stop: 'SIGSTOP', signal: 'SIGKILL', lockHeld: true, acknowledged: false,
    directorySynced: true, journalSha256: race.journalSha256,
  });

  // The common replay checks both read pairs, the survivor's success and
  // the final digest against the block observed by the miner and wallet.
  delete controller.takeover;
  start.exit = 0;
  step.exit = 0;
  race.outcomes[writer] = 'published';
  return { ...trial, controller };
}

export function verifyTakeover(run, vm, fork) {
  return verifyConcurrent(projectConcurrent(run), vm, fork);
}

export function verifyTakeoverTrials(read, suffix = '') {
  const ids = verifyConcurrentTrials(name => projectConcurrent(read(name)), suffix);
  const all = [...ids, ...verifyConcurrentArchive()];
  assert.equal(new Set(all).size, all.length, 'Expected independent takeover trials');
  return ids;
}

function readTakeoverArchive(name) {
  const url = new URL(`../evidence/v0.12-dev.20/${name}.json`, import.meta.url);
  const trial = JSON.parse(readFileSync(url));
  assert.ok(hasArchivedTakeoverPair(trial.controller?.source_sha256), 'Expected the original dev.20 recovery scripts');
  return trial;
}

export function archivedTakeoverIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const name = fork.toLowerCase();
    ids.push(...verifyConcurrent(readTakeoverArchive(`ordinary-${name}-proc`), false, fork));
    for (const vm of [false, true]) {
      const trial = readTakeoverArchive(`fork-${name}-${vm ? 'vm' : 'proc'}`);
      ids.push(...verifyTakeover(trial, vm, fork));
    }
  }
  return ids;
}

export function verifyArchive() {
  return verifyTakeoverTrials(readTakeoverArchive);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified interrupted writers and directory sync by the surviving recovery process.');
}
