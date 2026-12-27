// Replay a disconnect before the miner can see the payment. The control
// keeps delivery unknown and the two explicit retries settle exactly once.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertFreshReconnectIds } from './verify-return-reconnect.mjs';
import { verifyArchivedDropSpend, verifyDropSpend, verifyRetainedSpend } from './verify-spend.mjs';

const modes = ['single', 'double', 'control'];
const base = new URL('../evidence/v0.12-dev.7/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', base)));

function checkDrop(run, vm, mode, verify) {
  assert.ok(modes.includes(mode), 'Unknown early disconnect scenario');
  const decision = mode === 'control' ? 'hold' : 'reannounce';
  return verify(run, vm, mode !== 'single', decision);
}

export function verifyDrop(run, vm, mode) {
  return checkDrop(run, vm, mode, verifyArchivedDropSpend);
}

export function verifyCurrentDrop(run, vm, mode) {
  return checkDrop(run, vm, mode, verifyDropSpend);
}

function collect(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    for (const mode of modes) {
      const run = read(mode + '-' + topology + suffix);
      ids.push(...verify(run, topology === 'vm', mode));
    }
  }
  return ids;
}

export function verifyDropTrials(read, suffix = '') {
  const ids = collect(read, suffix, verifyDrop);
  assertFreshReconnectIds(ids);
  return ids;
}

export function verifyArchive() {
  return verifyDropTrials(archived);
}

export function assertFreshDropIds(ids) {
  const retained = ['single', 'control'].flatMap(mode =>
    verifyRetainedSpend(archived(mode + '-proc-retained'), mode));
  assertFreshReconnectIds([...collect(archived, '', verifyDrop), ...retained, ...ids]);
}

export function verifyCurrentDropTrials(read, suffix = '') {
  const ids = collect(read, suffix, verifyCurrentDrop);
  assertFreshDropIds(ids);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified disconnected returns, unresolved controls and single settlement after explicit reannouncement.');
}
