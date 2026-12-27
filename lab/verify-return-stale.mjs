// Block 107 was synced before its writer died. The new tip is at 108
// in both cases, but only the control chain still contains that block.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  archivedAdvancedIds, checkAdvancedSources, verifyAdvanced, verifyAdvancedTrials,
} from './verify-return-advanced.mjs';
import { hasStalePair } from './verify-spend.mjs';
import { archivedReceiptIds, publicationPrefix } from './verify-return-reconcile-ack.mjs';
import {
  archivedReconciliationIds, verifyReconcile, verifyReconcilePrefixes,
} from './verify-return-reconcile.mjs';
import { checkSource } from './verify-return-displaced.mjs';

function checkController(trial) {
  checkAdvancedSources(trial);
  const controller = publicationPrefix(trial.controller, {
    mode: 'recover-advanced', reads: [65, 66], exit: 77,
    recovery: {
      outcome: 'displaced', height: 107, tipHeight: 108, confirmations: 0,
      pending: true, acknowledged: false, sameFile: true,
    },
  });
  const scripts = controller.source_sha256;
  checkSource(scripts, 'lab/stale_trial.py');
  for (const path of ['lab/stale_trial.py', 'lab/advanced_trial.py', 'lab/payment_advanced.py']) {
    delete scripts[path];
  }
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 70 && events.every(row => row && typeof row === 'object'));
  const controller = checkController(trial);
  const saved = { height: 107, tip: events[52].tip, chainwork: 'd8'.padStart(64, '0'), pending: 0 };
  const { tip, previous, utxoHash } = events[60];
  const ids = [previous, tip, utxoHash];
  for (const value of ids) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 108, tip, chainwork: 'da'.padStart(64, '0'), pending: 1 };
  const inclusion = { height: saved.height, hash: saved.tip, previous: events[50].tip, active: false };

  // Match the same partition roles and VM interfaces as the previous fork.
  // Both wallets must return to their original unconfirmed balances.
  const balances = { A: events[17].wallet, C: events[19].wallet };
  function pending(row, event = 'superseded') {
    const proof = {
      ...row, event, ...active, previous, utxoHash, inclusion,
      confirmations: 0, tipTransactions: 1, replacementTransactions: 1,
    };
    if (row.id !== 'B') {
      assert.ok(balances[row.id]);
      const { spendableSats, pendingSats } = balances[row.id];
      Object.assign(proof, { walletConfirmations: 0, spendableSats, pendingSats });
    }
    return proof;
  }
  assert.deepEqual(events[58], { ...events[41], ...saved });
  assert.deepEqual(events[59], { ...events[42], ...saved });
  assert.deepEqual(events[60], pending(events[43], 'supersede'));
  assert.deepEqual(events[61], { ...events[44], ...active });
  // Three full audits, then fresh reads by the restarted process.
  assert.deepEqual(events.slice(62, 67), events.slice(53, 58).map(row => pending(row)));

  // Verify the real shutdown state before checking the earlier prefix.
  // The shared verifier checks the rest of each halt and rebuilds the
  // journal digest from the signed transaction and the original 107.
  const halts = events.slice(67).map(row => {
    const { height, tip, chainwork, pending } = row;
    assert.deepEqual({ height, tip, chainwork, pending }, active);
    return { ...row, ...saved };
  });
  return { ids, run: { ...trial, events: [...events.slice(0, 58), ...halts], controller } };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent stale receipt observations');
  return ids;
}

export function verifyStale(trial, vm, fork) {
  const { ids, run } = project(trial);
  return independent([...verifyReconcile(run, vm, fork), ...ids]);
}

export function verifyStaleTrials(read, suffix = '') {
  return verifyStalePrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyStalePrefixes(read, suffix) {
  const ids = verifyReconcilePrefixes(name => {
    const { run, ids: continuation } = read(name);
    const prefix = project(run);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedReconciliationIds(), ...archivedReceiptIds(), ...archivedAdvancedIds()]);
  return ids;
}

function readArchive(name) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.26/${name}.json`, import.meta.url)));
}

function pinned(trial) {
  assert.ok(hasStalePair(trial?.source_sha256), 'Expected the original dev.26 spending scripts');
  return trial;
}

export function archivedStaleIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyAdvanced(pinned(readArchive(`control-${id}-proc`)), false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyStale(pinned(readArchive(name)), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyArchive(read = readArchive) {
  // The bundled archive is immutable. A fresh six-trial replay may
  // instead use today's guest, provided both controls use it as well.
  let guest;
  function load(name) {
    const trial = read(name);
    if (read === readArchive) pinned(trial);
    const digest = trial?.source_sha256?.['lab/spend-guest.mjs'];
    guest ??= digest;
    assert.equal(digest, guest, 'Mixed spending guests in stale receipt evidence');
    return trial;
  }
  const ids = verifyStaleTrials(load);
  const controls = verifyAdvancedTrials(name => {
    const trial = load(name.replace('fork-', 'control-'));
    checkAdvancedSources(trial);
    return trial;
  }, '-proc');
  independent([...ids, ...controls, ...archivedAdvancedIds()]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified refusal of the displaced receipt and recovery on the active control branch.');
}
