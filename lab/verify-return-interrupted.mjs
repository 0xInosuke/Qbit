// The first observer at 105 receives B's answer but never consumes the
// wallet reply. Its successor must request both observations again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous, verifyBounded, verifyBoundedTrials } from './verify-return-bounded.mjs';

const driver = 'lab/interrupted_trial.py';
const index = 'lab/spend-index.mjs';

function sourceHash(path) {
  const bytes = readFileSync(new URL('../' + path, import.meta.url));
  return createHash('sha256').update(bytes).digest('hex');
}

// Both fault targets use the same native observations. Each caller checks
// and removes only its own driver hashes before replaying the common steps.
export function projectRecovery({ controller, events, ...run }) {
  assert.ok(Array.isArray(events) && Array.isArray(controller?.steps) && controller.source_sha256);
  const { interruption, steps, ...journal } = controller;
  assert.equal(steps.length, 4);
  assert.ok(steps.every(step => Array.isArray(step?.reads)), 'Missing observer read list');
  const [initial, retry, stopped, resumed] = steps;
  assert.equal(run.source_sha256?.[index], sourceHash(index), 'Expected the current spend index');

  // Derive positions from the native events, independently of the journal.
  // Each discarded answer must agree with the fresh read at the stable tip.
  const miner = events.findIndex(row => row?.id === 'B' && row.event === 'reconfirmed');
  const wallet = events.findIndex(row => row?.id === 'C' && row.event === 'halt') - 1;
  assert.ok(miner >= 0 && miner + 2 < wallet && events[wallet], 'Missing the recovery interval');
  assert.deepEqual(resumed.reads, [miner + 2, wallet], 'Expected two fresh reads after restart');
  const original = events[miner];
  assert.equal(original.index?.readBlocks, 1, 'Expected one new block before interruption');
  assert.deepEqual(events[miner + 2], {
    ...original, index: { ...original.index, readBlocks: 0 },
  }, 'The new miner read must preserve the ledger without downloading another block');
  assert.deepEqual(events[miner + 1], events[wallet], 'Discarded wallet reply differs');
  assert.deepEqual(interruption, {
    signal: 'SIGKILL', checkpoint: 'after-miner-before-wallet-reply',
    wallet: events[wallet].id, discarded: miner + 1,
  });
  assert.deepEqual(stopped, {
    reads: [miner], exit: -9, state: 'unknown',
    beforeSha256: retry.afterSha256, afterSha256: retry.afterSha256,
  });

  // Keep the first index refresh for the native replay. Remove its unused
  // wallet reply and the redundant refresh after checking both above.
  const last = { ...resumed, reads: [miner, wallet - 2] };
  return {
    ...run, events: events.toSpliced(miner + 1, 2),
    controller: { ...journal, steps: [initial, retry, last] },
  };
}

function projectBounded({ controller, ...run }) {
  assert.ok(controller?.source_sha256);
  const { [driver]: digest, ...source_sha256 } = controller.source_sha256;
  assert.equal(digest, sourceHash(driver));
  return projectRecovery({ ...run, controller: { ...controller, source_sha256 } });
}

export function verifyInterrupted(run, vm, fork) {
  return verifyBounded(projectBounded(run), vm, fork);
}

export function verifyInterruptedTrials(read, suffix = '') {
  const ids = verifyBoundedTrials(name => projectBounded(read(name)), suffix);
  const all = [...previous(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected independent trials after dev.15');
  return ids;
}

export function verifyArchive() {
  const base = new URL('../evidence/v0.12-dev.16/', import.meta.url);
  return verifyInterruptedTrials(name => JSON.parse(readFileSync(new URL(name + '.json', base))));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified observer interruption, discarded replies and two fresh reads on both forks.');
}
