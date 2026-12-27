// Replay the two independent restarts and a delayed reconfirmation on each
// topology. Disconnected wallet controls have their own daemon profiles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyInterruption } from './check-backup-interruption.mjs';
import { verifyFreshness } from './check-freshness.mjs';
import { verifyBranch } from './check-payment-branch.mjs';
import { verifySpendTrial } from './check-payment-change.mjs';
import { verifyReceiptTrial } from './check-payment-receipt.mjs';
import { verifyInclusionTrial } from './check-payment-status.mjs';
import { verifyChange } from './check-request-change.mjs';
import { verifyRecovery } from './check-request-recovery.mjs';
import { verifyStage } from './check-stage-restore.mjs';
import { verifyArchive as historicalPayers, verifyPayerOffline } from './verify-payer-offline.mjs';
import { verifyIndexedReorg } from './verify-payer-reorg.mjs';
import { verifyRecoveryRuns } from './verify-payment-restart.mjs';
import { verifyTrials } from './verify-payment.mjs';

const load = path => JSON.parse(readFileSync(new URL('../evidence/' + path + '.json', import.meta.url)));
const offline = load('v0.8/stability').daemon_sha256;
const review = load('v0.11-dev.6/build').binarySha256;

function walletControls(read) {
  const freshness = read('freshness');
  const stage = read('stage');
  const interruption = read('interruption');
  const recovery = read('recovery');
  const change = read('change');
  for (const run of [freshness, stage, interruption, recovery, change]) {
    assert.equal(run.binarySha256, offline);
  }
  verifyFreshness(freshness);
  verifyStage(stage);
  verifyInterruption(interruption);
  verifyRecovery(recovery);
  verifyChange(change);
  assert.deepEqual(read('legacy'), load('v0.11-dev.15/legacy'));
  return [
    ...recovery.issued, freshness.inputTxid, freshness.txid,
    stage.inputTxid, stage.spendTxid, interruption.bindingSha256,
  ];
}

function paymentControls(read) {
  const status = read('status');
  verifyInclusionTrial(status);
  const { empty, mined, extended } = status.previousBlocks.moved;
  return [
    empty, mined, extended,
    ...verifyRecoveryRuns(read('restart'), read('inactive'), status, read('status-boundaries')),
    ...verifyBranch(read('branch')),
    ...verifyTrials(read('payment'), read('boundaries'), read('guard'), review),
    ...verifySpendTrial(read('payment-change')),
    ...verifyReceiptTrial(read('receipt')),
  ];
}

export function verifyDisconnectedRuns(read) {
  return [...walletControls(read), ...paymentControls(read)];
}

export function verifyResumeRuns(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const run = name => read(name + '-' + mode + suffix);
    ids.push(...verifyPayerOffline(run('payer'), vm));
    ids.push(...verifyPayerOffline(run('retry'), vm));
    ids.push(...verifyIndexedReorg(run('delayed'), vm, 'delayed'));
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent recovery trials');
  return ids;
}

export function verifyArchive() {
  const current = verifyResumeRuns(name => load('v0.11-dev.16/' + name));
  const ids = [...historicalPayers(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh payer identities');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified independent payer restarts, delayed reconfirmations and disconnected controls.');
}
