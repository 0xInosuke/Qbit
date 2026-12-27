// Rebuild the path from the active return to the two reader tips.
// Both receipts must still identify the payment block, even on retry.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedLateIds, projectLate, verifyLatePrefixes } from './verify-return-late-recovery.mjs';
import { verifyCheck } from './verify-return-renew-check.mjs';
import { checkSpendingGuest } from './verify-spend.mjs';

const recovery = {
  mode: 'recover-depth', minedAt: 117, startedAfter: [128, 136],
  reads: [129, 130, 131, 132], eventCount: 145, checkDescendants,
};

function checkDescendants(events, confirmed) {
  const miner = events[recovery.minedAt];
  const online = events[113].id === 'A' ? 0 : 2;
  const activeInclusion = { height: 113, hash: miner.tip, previous: confirmed[1].previous, active: true };
  const descendants = [];
  const ids = [];

  function extend(index, height) {
    const { tip } = events[index];
    const { utxoHash } = events[index + 2];
    for (const value of [tip, utxoHash]) {
      assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
      assert.notEqual(value, events[0].tip);
      ids.push(value);
    }
    const chainwork = (2 * (height + 1)).toString(16).padStart(64, '0');
    const active = { height, tip, chainwork, pending: 0 };
    assert.deepEqual(events[index], { ...miner, ...active, event: 'extend-return' });

    const previous = descendants.at(-1) ?? miner.tip;
    descendants.push(tip);
    const confirmations = descendants.length + 1;
    const peers = confirmed.map(row => ({
      ...row, ...active, event: `return-depth-${height}`, activeInclusion, descendants: [...descendants],
      previous, tipTransactions: 1, utxoHash, confirmations,
      ...(row.id !== 'B' && { walletConfirmations: confirmations }),
      ...(row.id === 'C' && { debit: { ...row.debit, confirmations } }),
    }));
    assert.deepEqual(events.slice(index + 1, index + 4), peers);
    return { active, peers, pair: [peers[1], peers[online]] };
  }

  // B adds two blocks before publication and one more before reuse.
  extend(121, 114);
  const first = extend(125, 115);
  assert.deepEqual(events.slice(129, 133), [...first.pair, ...first.pair]);
  const retry = extend(133, 116);
  assert.deepEqual(events.slice(137, 142), [...retry.pair, ...retry.peers]);
  return { active: retry.active, ids };
}

function project(trial, control) {
  checkSpendingGuest(trial?.source_sha256, 36);
  const sources = { ...trial.controller?.source_sha256 };
  for (const path of ['lab/depth_trial.py', 'lab/payment_depth.py']) {
    checkSource(sources, path);
    delete sources[path];
  }
  const controller = { ...trial.controller, source_sha256: sources };
  return projectLate({ ...trial, controller }, control, recovery);
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent confirmation depth observations');
  return ids;
}

export function verifyDepth(trial, vm, fork, control = false) {
  const { run, ids } = project(trial, control);
  return independent([...verifyCheck(run, vm, fork), ...ids]);
}

function readArchive(name) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.36/${name}.json`, import.meta.url)));
}

function verifyTrials(read, suffix, control) {
  const ids = verifyLatePrefixes(name => {
    const trial = read(control ? name.replace('fork-', 'control-') : name);
    return project(trial, control);
  }, suffix);
  independent([...ids, ...archivedLateIds()]);
  return ids;
}

export function verifyDepthTrials(read, suffix = '') {
  return verifyTrials(read, suffix, false);
}

export function verifyControls(read = readArchive) {
  return verifyTrials(read, '-proc', true);
}

export function verifyArchive(read = readArchive) {
  const ids = verifyDepthTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified the same receipt at three and four confirmations and refusal in both pending controls.');
}
