// The first miner read and wallet read straddle a fork. Derive their
// positions from the native timeline, never from the controller's claims.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as verifyEarlierForks } from './verify-return.mjs';
import { collectReplacementTrials } from './verify-return-arrival.mjs';
import { currentControllerSources, journalHash } from './verify-return-controller.mjs';
import { assertFreshRecheckIds, verifyCurrentRecheck } from './verify-return-recheck.mjs';
import { verifyRollback } from './verify-return-rollback.mjs';
import { verifySettled } from './verify-return-settled.mjs';
import { verifyCurrentSpend } from './verify-spend.mjs';

function controllerSources() {
  const sources = currentControllerSources();
  for (const name of ['rollback_controller', 'rollback_trial', 'mixed_controller', 'mixed_trial']) {
    const path = 'lab/' + name + '.py';
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    sources[path] = createHash('sha256').update(bytes).digest('hex');
  }
  return sources;
}

export function verifyMixed({ controller, ...run }, vm, fork) {
  assert.ok(fork === 'A' || fork === 'C', 'Expected isolated wallet A or C');
  const online = fork === 'A' ? 'C' : 'A';
  const { events } = run;
  assert.ok(Array.isArray(events));
  const position = (id, event) => {
    const index = events.findIndex(row => row?.id === id && row.event === event);
    assert.ok(index >= 0, 'Missing ' + id + '.' + event);
    return index;
  };
  const mixed = position(fork, 'reconnect') + 1;
  const retry = position('B', 'remine') - 1;
  const final = position('C', 'halt') - 1;
  assert.ok(mixed < retry && retry < final, 'Unexpected observation order');

  // Remove only the three extra wallet lookups. The original fork replay
  // checks the full native exchange, including the ordinary A/B/C audits.
  const native = events.filter((_, index) => index !== mixed && index !== retry && index !== final);
  const ids = verifyCurrentSpend({ ...run, events: native }, vm, fork);
  const wallet = event => native.find(row => row.id === online && row.event === event);
  assert.deepEqual(events[mixed], wallet('rolled-back'), 'Wrong wallet observation after reconnect');
  assert.deepEqual(events[retry], wallet('rolled-back'), 'Wrong wallet observation on retry');
  assert.deepEqual(events[final], wallet('reconfirmed'), 'Wrong wallet observation after mining');

  const { txid, signedDigest } = events[position('C', 'spend-pending')].spend;
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const pending = { ...before, state: 'pending' };
  const { height, tip } = events[final];
  const confirmed = { ...before, state: 'confirmed', height, blockHash: tip };
  function step(event, index, prior, next, exit) {
    const miner = position('B', event);
    assert.ok(miner < index, 'Expected the miner read before the wallet read');
    return {
      reads: [miner, index], beforeSha256: journalHash(prior), afterSha256: journalHash(next),
      state: next.state, exit,
    };
  }
  assert.deepEqual(controller, {
    source_sha256: controllerSources(), before, permissions: '0600',
    steps: [
      step('first-confirmed', mixed, before, before, 75),
      step('rolled-back', retry, before, pending, 0),
      step('reconfirmed', final, pending, confirmed, 0),
    ],
  });
  return ids;
}

const archive = version => name => {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
};

function collectForks(read, verify, suffix) {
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

export function verifyMixedTrials(read, suffix = '') {
  assert.ok(['', '-proc', '-vm'].includes(suffix), 'Unknown mixed-read topology');
  const ids = collectForks(read, verifyMixed, suffix);
  const settled = archive(12);
  const compatibility = ['single', 'double', 'control'].flatMap(mode =>
    verifyCurrentRecheck(settled(mode + '-proc-prior'), false, mode));
  assertFreshRecheckIds([
    ...verifyEarlierForks(), ...compatibility, ...collectReplacementTrials(settled, '', verifySettled),
    ...collectForks(archive(13), verifyRollback), ...ids,
  ]);
  return ids;
}

export function verifyArchive() {
  return verifyMixedTrials(archive(14));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified rejection of mixed chain tips, fresh reads and settlement after each private fork.');
}
