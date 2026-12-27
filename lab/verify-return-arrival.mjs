// C's first native submission is held until the replacement window closes.
// Only B's receipt can suppress the authorized fallback. The control still
// needs two calls and transfers exactly one payment on the new connection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertFreshDropIds } from './verify-return-drop.mjs';
import { verifyArchivedArrivalSpend, verifyDeferredSpend, verifyDropSpend } from './verify-spend.mjs';

const modes = ['single', 'double', 'control'];
const base = new URL('../evidence/v0.12-dev.8/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', base)));

export function verifyArrival(run, vm, mode) {
  assert.ok(modes.includes(mode), 'Unknown replacement arrival scenario');
  const decision = mode === 'control' ? 'reannounce' : 'defer';
  return verifyArchivedArrivalSpend(run, vm, mode !== 'single', decision);
}

export function verifyCurrentArrival(run, vm, mode) {
  assert.ok(modes.includes(mode), 'Unknown replacement arrival scenario');
  if (mode === 'control') return verifyDropSpend(run, vm, true, 'reannounce');
  return verifyDeferredSpend(run, vm, mode === 'double');
}

export function collectReplacementTrials(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    for (const mode of modes) {
      const run = read(mode + '-' + topology + suffix);
      ids.push(...verify(run, topology === 'vm', mode));
    }
  }
  return ids;
}

function holdIds() {
  return verifyArchivedArrivalSpend(archived('hold-proc'), false, true, 'hold');
}

export function verifyArrivalTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifyArrival);
  assertFreshDropIds([...holdIds(), ...ids]);
  return ids;
}

export function verifyArchive() {
  return verifyArrivalTrials(archived);
}

export function assertFreshArrivalIds(ids) {
  const previous = collectReplacementTrials(archived, '', verifyArrival);
  assertFreshDropIds([...previous, ...holdIds(), ...ids]);
}

export function verifyCurrentArrivalTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifyCurrentArrival);
  assertFreshArrivalIds(ids);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified one deferred submission, independent suppression and two-call controls on fresh links.');
}
