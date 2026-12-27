// The late trials require an actual controlled delivery. Early arrival may
// be valid on a live link, but cannot establish that a redundant retry stopped.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous } from './verify-return-relay.mjs';
import { verifyCurrentRelay, verifyLateRelay } from './verify-spend.mjs';

const modes = ['single', 'double', 'control'];

function checkLate(run, vm, mode, verify) {
  assert.ok(modes.includes(mode), 'Unknown late delivery scenario');
  const controlled = mode !== 'control';
  const ids = verify(run, vm, mode !== 'single', controlled);
  const sent = run.events.find(row => row.event === 'relay-sent');
  assert.equal(sent.announcement, controlled ? 'release' : 'retry', 'Expected the selected delivery path');
  return ids;
}

export function verifyLate(run, vm, mode) {
  return checkLate(run, vm, mode, verifyLateRelay);
}

export function verifyCurrentLate(run, vm, mode) {
  return checkLate(run, vm, mode, verifyCurrentRelay);
}

function checkTrials(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    for (const mode of modes) {
      const run = read(mode + '-' + topology + suffix);
      ids.push(...verify(run, topology === 'vm', mode));
    }
  }
  const all = [...previous(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected fresh late delivery and retry trials');
  return ids;
}

export function verifyLateTrials(read, suffix = '') {
  return checkTrials(read, suffix, verifyLate);
}

export function verifyCurrentLateTrials(read, suffix = '') {
  return checkTrials(read, suffix, verifyCurrentLate);
}

export function verifyArchive() {
  const base = new URL('../evidence/v0.12-dev.4/', import.meta.url);
  return verifyLateTrials(name => JSON.parse(readFileSync(new URL(name + '.json', base))));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified controlled late arrivals, suppressed retries and single settlement on both topologies.');
}
