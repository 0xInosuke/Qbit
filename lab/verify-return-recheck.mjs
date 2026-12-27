// The first recovery dies before receiving B's observation. Its successor
// has only the original journal and must query B again on the same link.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectReplacementTrials } from './verify-return-arrival.mjs';
import {
  assertFreshControllerIds, verifyCurrentController, verifyReceiptController,
} from './verify-return-controller.mjs';

function checkRecheck(run, vm, mode, verify) {
  const { events, controller } = run;
  assert.ok(Array.isArray(events) && Array.isArray(controller?.recoveryCommands));
  const { restart, recoveryCommands, ...journal } = controller;
  const hold = mode === 'control';
  const first = events.findIndex(row => row?.event === 'receipt-pending');
  const anchor = hold ? 'observe-replacement' : 'resume-return';
  const start = events.findIndex(row => row?.event === anchor) + 1;
  assert.ok(first > 0 && start > first, 'Missing the first recovery interval');

  // Replay all ordinary events and commands with the native verifier. The
  // control already records its empty observation in observe-replacement.
  const commands = hold ? ['recheck-relay'] : ['recheck-late', 'recheck-relay'];
  const extra = commands.length;
  const offset = start - first;
  const ids = verify({
    ...run,
    events: events.toSpliced(start, extra),
    controller: { ...journal, recoveryCommands: recoveryCommands.toSpliced(offset, extra) },
  }, vm, mode);

  // Derive the additional reads from the independently validated miner
  // receipt or empty replacement check, including the VM boot and channel.
  const { delivery, ...receipt } = events[start + extra];
  const sample = { ...receipt, samePeer: true, retrySuppressed: !hold };
  for (const [index, event] of commands.entries()) {
    assert.deepEqual(events[start + index], { ...sample, event }, 'Inconsistent miner observation');
    assert.equal(recoveryCommands[offset + index], 'B.' + event);
  }
  assert.deepEqual(restart, {
    signal: 'SIGKILL',
    checkpoint: 'before-miner-reply',
    journalSha256: journal.beforeSha256,
    resumeIndex: offset + extra - 1,
  });
  return ids;
}

export function verifyRecheck(run, vm, mode) {
  return checkRecheck(run, vm, mode, verifyReceiptController);
}

export function verifyCurrentRecheck(run, vm, mode) {
  return checkRecheck(run, vm, mode, verifyCurrentController);
}

const base = new URL('../evidence/v0.12-dev.11/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', base)));

function priorIds() {
  return ['single', 'double', 'control'].flatMap(mode =>
    verifyReceiptController(archived(mode + '-proc-prior'), false, mode));
}

export function assertFreshRecheckIds(ids) {
  assertFreshControllerIds([...priorIds(), ...collectReplacementTrials(archived, '', verifyRecheck), ...ids]);
}

export function verifyRecheckTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifyRecheck);
  assertFreshControllerIds([...priorIds(), ...ids]);
  return ids;
}

export function verifyCurrentRecheckTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifyCurrentRecheck);
  assertFreshRecheckIds(ids);
  return ids;
}

export function verifyArchive() {
  return verifyRecheckTrials(archived);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified fresh miner reads after two controller interruptions, including empty-link controls.');
}
