// Bind each controller restart to the signed return and the miner's active
// branch. The pending journal must have no trace of the displaced block.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as forkIds } from './verify-return.mjs';
import { currentControllerSources, journalHash } from './verify-return-controller.mjs';
import { assertFreshRecheckIds, verifyCurrentRecheck } from './verify-return-recheck.mjs';
import { verifyArchive as settledIds } from './verify-return-settled.mjs';
import { verifyCurrentSpend } from './verify-spend.mjs';

function controllerSources() {
  const sources = currentControllerSources();
  for (const path of ['lab/rollback_controller.py', 'lab/rollback_trial.py']) {
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    sources[path] = createHash('sha256').update(bytes).digest('hex');
  }
  return sources;
}

export function verifyRollback({ controller, ...run }, vm, fork) {
  assert.ok(fork === 'A' || fork === 'C', 'Expected isolated wallet A or C');
  // Replay the signed payments, branch work, orphan, wallets, index,
  // transfer counters and shutdown before relying on any native row.
  const ids = verifyCurrentSpend(run, vm, fork);
  const online = fork === 'A' ? 'C' : 'A';
  const { txid, signedDigest } = run.events.find(row => row.id === 'C' && row.event === 'spend-pending').spend;
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const steps = [];
  let beforeSha256 = journalHash(before);
  for (const event of ['first-confirmed', 'rolled-back', 'reconfirmed']) {
    const { tip, height, pending } = run.events.find(row => row.id === 'B' && row.event === event);
    const journal = pending
      ? { ...before, state: 'pending' }
      : { ...before, state: 'confirmed', blockHash: tip, height };
    const afterSha256 = journalHash(journal);
    steps.push({
      event, reads: ['B.' + event, online + '.' + event],
      beforeSha256, afterSha256, state: journal.state, exit: pending ? 'SIGKILL' : 0,
    });
    beforeSha256 = afterSha256;
  }
  assert.deepEqual(controller, { source_sha256: controllerSources(), before, permissions: '0600', steps });
  return ids;
}

function archived(name, version = 13) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

export function verifyRollbackTrials(read, suffix = '') {
  assert.ok(['', '-proc', '-vm'].includes(suffix), 'Unknown rollback topology');
  const ids = [];
  for (const topology of ['-proc', '-vm']) {
    if (suffix && suffix !== topology) continue;
    for (const fork of ['A', 'C']) {
      const run = read('fork-' + fork.toLowerCase() + topology);
      ids.push(...verifyRollback(run, topology === '-vm', fork));
    }
  }
  const compatibility = ['single', 'double', 'control'].flatMap(mode =>
    verifyCurrentRecheck(archived(mode + '-proc-prior', 12), false, mode));
  assertFreshRecheckIds([...forkIds(), ...settledIds(), ...compatibility, ...ids]);
  return ids;
}

export function verifyArchive() {
  return verifyRollbackTrials(archived);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified rollback, interrupted recovery and fresh confirmation for both competing wallets.');
}
