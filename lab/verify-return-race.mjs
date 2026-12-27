// B saw an empty pool at its final recheck. The controlled payment
// crosses the wire before C's fallback, with B's receipt still pending.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertFreshArrivalIds, collectReplacementTrials } from './verify-return-arrival.mjs';
import { verifyDropSpend, verifyRacingSpend } from './verify-spend.mjs';

export function verifyRace(run, vm, mode) {
  if (mode === 'control') return verifyDropSpend(run, vm, true, 'reannounce');
  assert.ok(mode === 'single' || mode === 'double', 'Unknown fallback race scenario');
  return verifyRacingSpend(run, vm, mode === 'double');
}

export function verifyRaceTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifyRace);
  assertFreshArrivalIds(ids);
  return ids;
}

export function verifyArchive() {
  const base = new URL('../evidence/v0.12-dev.9/', import.meta.url);
  return verifyRaceTrials(name => JSON.parse(readFileSync(new URL(name + '.json', base))));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified sender-side suppression after an empty miner recheck, independent receipts and two-call controls.');
}
