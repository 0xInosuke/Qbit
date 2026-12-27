// Replay the native payment first, then bind both journal snapshots and
// every command issued by the restarted controller to that same payment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertFreshArrivalIds, collectReplacementTrials, verifyCurrentArrival } from './verify-return-arrival.mjs';
import { verifyCurrentDrop } from './verify-return-drop.mjs';
import { verifyRace } from './verify-return-race.mjs';
import { verifyCurrentReply } from './verify-return-reply.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(new URL('../' + path, import.meta.url));
const archive = version => name => JSON.parse(read(`evidence/v0.12-dev.${version}/${name}.json`));

// The two host scripts at ffad318 must stay paired for the dev.10 archive.
const archivedSources = {
  'lab/payment_controller.py': '96bd70e2e22ac059258bf4ffbbb4dd637e05abd55ef7a7ceb91bfb6e46013dcf',
  'lab/controller_trial.py': '0812dd39b7404b963b3477db999ff34a26cf2f4570b73d15ebaa372ccdecdc45',
};

export function journalHash(record) {
  // The controller writes one compact line with the keys in sorted order.
  return sha256(JSON.stringify(record, Object.keys(record).sort()) + '\n');
}

function checkController({ controller, ...run }, vm, mode, sources) {
  const hold = mode === 'control';
  const verify = hold ? verifyCurrentDrop : verifyCurrentReply;
  const ids = verify(run, vm, mode);
  const start = run.events.findIndex(row => row.event === 'retry-without-reply');
  const end = run.events.findIndex(row => row.event === (hold ? 'hold-return' : 'relay-sent'));
  assert.ok(start >= 0 && end > start, 'Missing payment recovery interval');
  const { txid, signedDigest } = run.events[start];
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const result = hold ? 'unknown' : 'received';
  const recovery = run.events.slice(start + 1, end + 1);
  assert.deepEqual(controller, {
    source_sha256: sources,
    before,
    beforeSha256: journalHash(before),
    afterSha256: journalHash({ ...before, state: result }),
    permissions: '0600',
    signal: 'SIGKILL',
    checkpoint: 'after-send-before-reply',
    recoveryExit: 0,
    recoveryCommands: recovery.map(row => row.id + '.' + row.event),
    result,
  });
  return ids;
}

export function verifyController(run, vm, mode) {
  return checkController(run, vm, mode, archivedSources);
}

export function verifyReceiptController(run, vm, mode) {
  // Preserve the exact pair used for the second interruption at 7895498.
  return checkController(run, vm, mode, {
    'lab/payment_controller.py': '768b091de82d70147d2135098c13b308ddfd128524255ff6575c7c1f27fbdbb0',
    'lab/controller_trial.py': '372ad9dc65358d663332cba1056a693ee860ec687a13f6475e06dda3599ec2a3',
  });
}

export function currentControllerSources() {
  return Object.fromEntries(Object.keys(archivedSources).map(path => [path, sha256(read(path))]));
}

export function verifyCurrentController(run, vm, mode) {
  return checkController(run, vm, mode, currentControllerSources());
}

function assertFreshRaceIds(ids) {
  const prior = archive(9);
  assertFreshArrivalIds([
    ...collectReplacementTrials(prior, '', verifyRace),
    ...verifyCurrentArrival(prior('single-proc-arrival'), false, 'single'),
    ...ids,
  ]);
}

export function verifyControllerTrials(readTrial, suffix = '') {
  const ids = collectReplacementTrials(readTrial, suffix, verifyController);
  assertFreshRaceIds(ids);
  return ids;
}

export function assertFreshControllerIds(ids) {
  assertFreshRaceIds([...collectReplacementTrials(archive(10), '', verifyController), ...ids]);
}

export function verifyCurrentControllerTrials(readTrial, suffix = '') {
  const ids = collectReplacementTrials(readTrial, suffix, verifyCurrentController);
  assertFreshControllerIds(ids);
  return ids;
}

export function verifyArchive() {
  return verifyControllerTrials(archive(10));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified controller restarts, independent miner receipts and unresolved controls without resubmission.');
}
