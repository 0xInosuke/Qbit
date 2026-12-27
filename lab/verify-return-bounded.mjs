// Check the miner and wallet reads against the native event order. Neither
// the reorganization nor the subsequent mined block can authorize a write
// until a new pair of observations agrees on the active payment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as earlierForks } from './verify-return.mjs';
import { collectReplacementTrials } from './verify-return-arrival.mjs';
import { currentControllerSources, journalHash } from './verify-return-controller.mjs';
import { verifyMixed } from './verify-return-mixed.mjs';
import { assertFreshRecheckIds, verifyCurrentRecheck } from './verify-return-recheck.mjs';
import { verifyRollback } from './verify-return-rollback.mjs';
import { verifySettled } from './verify-return-settled.mjs';
import { verifyCurrentSpend } from './verify-spend.mjs';

function controllerSources() {
  const sources = currentControllerSources();
  for (const phase of ['rollback', 'mixed', 'bounded']) {
    for (const role of ['controller', 'trial']) {
      const path = `lab/${phase}_${role}.py`;
      const bytes = readFileSync(new URL('../' + path, import.meta.url));
      sources[path] = createHash('sha256').update(bytes).digest('hex');
    }
  }
  return sources;
}

export function verifyBounded({ controller, ...run }, vm, fork) {
  assert.ok(fork === 'A' || fork === 'C', 'Expected isolated wallet A or C');
  const online = fork === 'A' ? 'C' : 'A';
  const { events } = run;
  assert.ok(Array.isArray(events));
  function find(id, event) {
    const index = events.findIndex(row => row?.id === id && row.event === event);
    assert.ok(index >= 0, 'Missing ' + id + '.' + event);
    return index;
  }

  const first = [find('B', 'first-confirmed'), find(fork, 'reconnect') + 1];
  const retry = [find('B', 'rolled-back'), find('B', 'remine') + 1];
  const last = [find('B', 'reconfirmed'), find('C', 'halt') - 1];
  const indices = [...first, ...retry, ...last];
  assert.ok(indices.every((index, i) => !i || index > indices[i - 1]), 'Overlapping payment reads');

  // Keep all regular audits in the native replay. In particular the two
  // identical wallet replies at 105 must occupy different event positions.
  const lookups = new Map([[first[1], 'rolled-back'], [retry[1], 'reconfirmed'], [last[1], 'reconfirmed']]);
  const native = events.filter((row, index) => !lookups.has(index));
  const ids = verifyCurrentSpend({ ...run, events: native }, vm, fork);
  for (const [index, event] of lookups) {
    const audit = native.find(row => row.id === online && row.event === event);
    assert.deepEqual(events[index], audit, 'Wallet lookup disagrees with ' + online + '.' + event);
  }

  const { txid, signedDigest } = events[find('C', 'spend-pending')].spend;
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const { height, tip } = events[last[0]];
  const confirmed = { ...before, state: 'confirmed', height, blockHash: tip };
  const beforeSha256 = journalHash(before);
  function step(reads, exit, record) {
    return { reads, exit, state: record.state, beforeSha256, afterSha256: journalHash(record) };
  }
  assert.deepEqual(controller, {
    source_sha256: controllerSources(), before, permissions: '0600',
    steps: [step(first, 75, before), step(retry, 76, before), step(last, 0, confirmed)],
  });
  return ids;
}

const archive = version => name => {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
};

function collectForks(read, verify, suffix = '') {
  const ids = [];
  for (const topology of ['-proc', '-vm']) {
    if (suffix && topology !== suffix) continue;
    for (const fork of ['A', 'C']) {
      const run = read('fork-' + fork.toLowerCase() + topology);
      ids.push(...verify(run, topology === '-vm', fork));
    }
  }
  return ids;
}

export function verifyBoundedTrials(read, suffix = '') {
  assert.ok(['', '-proc', '-vm'].includes(suffix), 'Unknown bounded-read topology');
  const ids = collectForks(read, verifyBounded, suffix);
  const settled = archive(12);
  const compatibility = ['single', 'double', 'control'].flatMap(mode =>
    verifyCurrentRecheck(settled(mode + '-proc-prior'), false, mode));
  assertFreshRecheckIds([
    ...earlierForks(), ...compatibility, ...collectReplacementTrials(settled, '', verifySettled),
    ...collectForks(archive(13), verifyRollback), ...collectForks(archive(14), verifyMixed), ...ids,
  ]);
  return ids;
}

export function verifyArchive() {
  return verifyBoundedTrials(archive(15));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two tip changes, unchanged intents and fresh final confirmations on both forks.');
}
