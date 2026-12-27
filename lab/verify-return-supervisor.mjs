// The payment supervisor dies after B has answered. The replacement must
// reopen the same unresolved intent and request both observations again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyBounded, verifyBoundedTrials } from './verify-return-bounded.mjs';
import { journalHash } from './verify-return-controller.mjs';
import { projectRecovery, verifyInterrupted } from './verify-return-interrupted.mjs';

const driver = 'lab/supervisor_trial.py';
const supervisor = 'lab/payment_supervisor.py';

function sourceHash(path) {
  const bytes = readFileSync(new URL('../' + path, import.meta.url));
  return createHash('sha256').update(bytes).digest('hex');
}

function projectSupervisor({ controller, ...run }) {
  assert.ok(controller?.source_sha256 && controller.before);
  const { supervisor: lifecycle, source_sha256, ...journal } = controller;
  const { [driver]: driverHash, [supervisor]: supervisorHash, ...sources } = source_sha256;
  assert.equal(driverHash, sourceHash(driver));
  assert.equal(supervisorHash, sourceHash(supervisor));

  // The common replay checks the four sets of delivered reads against the
  // guest timeline. Only the first supervisor can see the interrupted read.
  const projected = projectRecovery({ ...run, controller: { ...journal, source_sha256: sources } });
  const { before, steps } = journal;
  const journalSha256 = journalHash(before);
  assert.deepEqual(lifecycle, {
    target: 'payment-supervisor',
    starts: [
      { mode: 'start', journalSha256, reads: steps.slice(0, 3).flatMap(step => step.reads), exit: -9 },
      { mode: 'recover', journalSha256, reads: steps[3].reads, exit: 0 },
    ],
  });
  return projected;
}

export function verifySupervisor(run, vm, fork) {
  return verifyBounded(projectSupervisor(run), vm, fork);
}

const archive = version => name => {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
};

export function verifySupervisorTrials(read, suffix = '') {
  // The bounded replay already checks earlier releases through dev.14.
  const ids = verifyBoundedTrials(name => projectSupervisor(read(name)), suffix);
  const all = [...ids];
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      all.push(...verifyBounded(archive(15)(name), vm, fork));
      all.push(...verifyInterrupted(archive(16)(name), vm, fork));
    }
  }
  assert.equal(new Set(all).size, all.length, 'Expected independent supervisor trials');
  return ids;
}

export function verifyArchive() {
  return verifySupervisorTrials(archive(17));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified supervisor termination, the original journal and fresh recovery reads on both forks.');
}
