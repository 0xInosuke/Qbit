// Follow a single signed return from the displaced block through a new
// confirmation. Reconstruct both journal digests from the native events.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { checkSpendingGuest, hasSettlementPair } from './verify-spend.mjs';
import {
  archivedDisplacementIds, checkSource, verifyDisplaced, verifyDisplacedPrefixes,
} from './verify-return-displaced.mjs';

// The original worker at 669a203 predates the post-sync interruption hook.
const worker = 'lab/payment_reconcile.py';
const dev23Worker = '7311a2e66a05518139f1c100a5a03748e6ba24395e5996c1c7f620203c471125';

function checkController(original, miner, tip) {
  const controller = structuredClone(original);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, reconciliation, steps, supervisor: { starts } } = controller;
  checkSource(source_sha256, 'lab/reconcile_trial.py');
  if (source_sha256[worker] !== dev23Worker) checkSource(source_sha256, worker);
  delete source_sha256['lab/reconcile_trial.py'];
  delete source_sha256[worker];

  const { txid, signedDigest } = miner;
  const payment = { txid, signedDigest, version: 1, state: 'confirmed' };
  const beforeSha256 = journalHash({ ...payment, height: 105, blockHash: miner.branch.orphan });
  const afterSha256 = journalHash({ ...payment, height: 107, blockHash: tip });
  assert.equal(controller.displaced?.journalSha256, beforeSha256);
  assert.notEqual(beforeSha256, afterSha256);
  assert.equal(starts.length, 5);
  assert.equal(steps.length, 7);
  const reads = [50, 51, 56, 57];
  assert.deepEqual(starts.pop(), { mode: 'reconcile', journalSha256: beforeSha256, reads, exit: 0 });
  assert.deepEqual(steps.pop(), { reads, exit: 0, state: 'confirmed', beforeSha256, afterSha256 });
  assert.deepEqual(reconciliation, {
    outcome: 'replaced', height: 107, journalSha256: afterSha256,
    directorySynced: true, acknowledged: true, sameFile: false,
  });
  delete controller.reconciliation;
  return controller;
}

function project(trial, vm) {
  const { events, controller, source_sha256 } = trial ?? {};
  assert.ok(Array.isArray(events) && events.length === 61 && events.every(row => row && typeof row === 'object'));
  checkSpendingGuest(source_sha256, 23);
  checkSource(source_sha256, 'lab/spend-index.mjs');

  // The reader at 106 and the new writer use independent request pairs.
  assert.deepEqual(events.slice(50, 52), events.slice(48, 50));
  const miner = events[50];
  assert.ok(miner.branch);
  const { tip } = events[52];
  const { utxoHash } = events[54];
  for (const value of [tip, utxoHash]) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 107, chainwork: 'd8'.padStart(64, '0'), tip, pending: 0 };
  assert.deepEqual(events[52], {
    id: 'B', event: 'mine-again', ...active, networkactive: true, connections: 2, walletCount: 0,
    ...(vm && { boot: miner.boot, channels: miner.channels }),
  });

  function confirmed(row) {
    const wallet = row.id !== 'B';
    return {
      ...row, ...active, event: 'reconciled', previous: miner.tip, utxoHash, confirmations: 1,
      ...(wallet && { walletConfirmations: 1, pendingSats: 0,
        spendableSats: row.id === 'A' ? 4_549_997_090 : 449_997_090 }),
    };
  }
  assert.deepEqual(events.slice(53, 56), events.slice(45, 48).map(confirmed));
  assert.deepEqual(events.slice(56, 58), events.slice(50, 52).map(confirmed));

  // Validate the real shutdown tip before adapting a copy for the shared
  // 106 verifier. That verifier checks roles, links and shutdown flags.
  const halts = events.slice(58).map(row => {
    const { height, chainwork, tip, pending } = row;
    assert.deepEqual({ height, chainwork, tip, pending }, active);
    return { ...row, height: 106, chainwork: miner.chainwork, tip: miner.tip, pending: 1 };
  });
  return {
    ids: [tip, utxoHash],
    run: { ...trial, events: [...events.slice(0, 50), ...halts], controller: checkController(controller, miner, tip) },
  };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent reconciliation observations');
  return ids;
}

export function verifyReconcile(trial, vm, fork) {
  const { run, ids } = project(trial, vm);
  return independent([...verifyDisplaced(run, vm, fork), ...ids]);
}

export function verifyReconcileTrials(read, suffix = '') {
  return verifyReconcilePrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyReconcilePrefixes(read, suffix) {
  const ids = verifyDisplacedPrefixes((name, vm) => {
    const { run, ids: continuation } = read(name);
    const prefix = project(run, vm);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedDisplacementIds()]);
  return ids;
}

function readArchive(name) {
  const url = new URL(`../evidence/v0.12-dev.23/${name}.json`, import.meta.url);
  const trial = JSON.parse(readFileSync(url));
  assert.ok(hasSettlementPair(trial.source_sha256), 'Expected the original dev.23 spending scripts');
  assert.equal(trial.controller?.source_sha256?.[worker], dev23Worker, 'Expected the original dev.23 worker');
  return trial;
}

export function archivedReconciliationIds() {
  const ids = [];
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyReconcile(readArchive(name), vm, fork));
    }
  }
  return ids;
}

export function verifyArchive() {
  return verifyReconcileTrials(readArchive);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified one return, a second reorganization and a synchronized replacement confirmation.');
}
