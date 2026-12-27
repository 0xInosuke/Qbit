// A child block arrived between the publisher's death and the receipt.
// The tip changes, but the journal still names the inclusion block at 107.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { checkSpendingGuest, hasAdvancedPair } from './verify-spend.mjs';
import { archivedReconciliationIds, verifyReconcile, verifyReconcilePrefixes } from './verify-return-reconcile.mjs';
import {
  archivedReceiptIds, publicationPrefix, verifyReconcileAck, verifyReconcileAckTrials,
} from './verify-return-reconcile-ack.mjs';

// The original guest, driver and reader at b54e793 must travel together.
const dev25Scripts = new Map([
  ['lab/advanced_trial.py', '535cbe3d502e4937540006dc0975406e321f26b502c7caf5f60a81c1b52ee078'],
  ['lab/payment_advanced.py', 'c707fbc4616c844160d2ad7fc834940a350334bb0fdff2086073a07dc5dcb95e'],
]);

export function checkAdvancedSources(trial) {
  checkSpendingGuest(trial?.source_sha256, 26);
  for (const path of dev25Scripts.keys()) checkSource(trial?.controller?.source_sha256, path);
}

function checkController(original, archived) {
  const controller = publicationPrefix(original, {
    mode: 'recover-advanced', reads: [62, 63], exit: 0,
    recovery: {
      outcome: 'reused', height: 107, tipHeight: 108, confirmations: 2, acknowledged: true, sameFile: true,
    },
  });
  for (const [path, digest] of dev25Scripts) {
    if (archived) assert.equal(controller.source_sha256[path], digest, path);
    delete controller.source_sha256[path];
  }
  return controller;
}

function project(trial) {
  const { events, source_sha256 } = trial ?? {};
  assert.ok(Array.isArray(events) && events.length === 67 && events.every(row => row && typeof row === 'object'));
  const archived = hasAdvancedPair(source_sha256);
  if (!archived) checkAdvancedSources(trial);
  const settled = events[52];
  const { tip } = events[58];
  const { utxoHash } = events[60];
  for (const value of [tip, utxoHash]) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 108, chainwork: 'da'.padStart(64, '0'), tip, pending: 0 };
  assert.deepEqual(events[58], { ...settled, ...active, event: 'advance-tip' });

  // Match all three audits and both new reader replies to their own
  // previous observations, including the wallet, boot and channel data.
  const observed = events.slice(53, 58).map(row => ({
    ...row, ...active, event: 'advanced', previous: settled.tip, utxoHash, confirmations: 2,
    ...(row.id !== 'B' && { walletConfirmations: 2 }),
    inclusion: { height: 107, hash: settled.tip, previous: row.previous, active: true },
    tipTransactions: 1,
  }));
  assert.deepEqual(events.slice(59, 64), observed);

  // Check the actual shutdown tip before replaying the common 107 prefix.
  const halts = events.slice(64).map(row => {
    const { height, chainwork, tip, pending } = row;
    assert.deepEqual({ height, chainwork, tip, pending }, active);
    return { ...row, height: 107, chainwork: settled.chainwork, tip: settled.tip };
  });
  const prefix = [...events.slice(0, 58), ...halts];
  return {
    ids: [tip, utxoHash],
    run: { ...trial, events: prefix, controller: checkController(trial.controller, archived) },
  };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent tip and receipt observations');
  return ids;
}

export function verifyAdvanced(trial, vm, fork) {
  const { run, ids } = project(trial);
  return independent([...verifyReconcile(run, vm, fork), ...ids]);
}

export function verifyAdvancedTrials(read, suffix = '') {
  const ids = verifyReconcilePrefixes(name => project(read(name)), suffix);
  independent([...ids, ...archivedReconciliationIds(), ...archivedReceiptIds()]);
  return ids;
}

function readArchive(name) {
  const url = new URL(`../evidence/v0.12-dev.25/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
}

function pinned(trial) {
  assert.ok(hasAdvancedPair(trial.source_sha256), 'Expected the original dev.25 spend-guest.mjs');
  return trial;
}

export function archivedAdvancedIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyReconcileAck(pinned(readArchive(`control-${id}-proc`)), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyAdvanced(pinned(readArchive(name)), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyArchive(read = readArchive) {
  const ids = verifyAdvancedTrials(name => pinned(read(name)));
  const controls = verifyReconcileAckTrials(name => pinned(read(name.replace('fork-', 'control-'))), '-proc');
  independent([...ids, ...controls, ...archivedReceiptIds()]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified recovery of the original confirmation after a coinbase-only tip extension.');
}
