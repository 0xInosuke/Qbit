// B may mine while the controller is down. Recovery must read the miner
// and sender again before recording a block against the original intent.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectReplacementTrials } from './verify-return-arrival.mjs';
import { currentControllerSources, journalHash } from './verify-return-controller.mjs';
import { verifyCurrentDrop } from './verify-return-drop.mjs';
import { assertFreshRecheckIds, verifyCurrentRecheck } from './verify-return-recheck.mjs';
import { verifyCurrentReply } from './verify-return-reply.mjs';

function verifyMined(run, vm, mode) {
  const { events } = run;
  const lost = events.findIndex(row => row?.event === 'resume-return') + 1;
  assert.ok(lost > 0, 'Missing stream resumption');
  // Only the lost observation is extra. Replay the full native payment,
  // reorganization, miner index, both wallets and final shutdown first.
  const ids = verifyCurrentReply({ ...run, events: events.toSpliced(lost, 1) }, vm, mode);
  assert.deepEqual(events[lost], {
    ...events[lost + 1], event: 'recheck-late', samePeer: true, retrySuppressed: true,
  }, 'Lost observation does not match the miner receipt');
  return ids;
}

export function verifySettled({ controller, ...run }, vm, mode) {
  const { events } = run;
  assert.ok(Array.isArray(events));
  const hold = mode === 'control';
  const ids = hold ? verifyCurrentDrop(run, vm, mode) : verifyMined(run, vm, mode);
  const dispatch = events.findIndex(row => row.event === 'retry-without-reply');
  const lost = events.findIndex(row => row.event === (hold ? 'observe-replacement' : 'recheck-late'));
  const resume = events.findIndex(row => row.id === 'B' &&
    row.event === (hold ? 'recheck-replacement' : 'reconfirmed'));
  assert.ok(dispatch >= 0 && lost > dispatch && resume > lost, 'Missing recovery interval');

  const { txid, signedDigest } = events[dispatch];
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const beforeSha256 = journalHash(before);
  const { height, tip } = events[resume];
  const after = hold ? before : { ...before, state: 'confirmed', height, blockHash: tip };

  // The supervisor continues the exercise during the outage. Only the
  // two recovery processes' own reads belong in their command transcript.
  const reads = events.slice(dispatch + 1, lost + 1);
  const fresh = events.slice(resume, resume + 2);
  assert.deepEqual(controller, {
    source_sha256: currentControllerSources(),
    before, beforeSha256, afterSha256: journalHash(after),
    permissions: '0600', signal: 'SIGKILL', checkpoint: 'after-send-before-reply',
    restart: {
      signal: 'SIGKILL', checkpoint: 'before-miner-reply',
      journalSha256: beforeSha256, resumeIndex: reads.length,
    },
    resume: { eventIndex: resume, journalSha256: beforeSha256 },
    recoveryExit: 0,
    recoveryCommands: [...reads, ...fresh].map(row => row.id + '.' + row.event),
    result: after.state,
  });
  return ids;
}

const base = new URL('../evidence/v0.12-dev.12/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', base)));

export function verifySettledTrials(read, suffix = '') {
  const ids = collectReplacementTrials(read, suffix, verifySettled);
  const compatibility = ['single', 'double', 'control'].flatMap(mode =>
    verifyCurrentRecheck(archived(mode + '-proc-prior'), false, mode));
  assertFreshRecheckIds([...compatibility, ...ids]);
  return ids;
}

export function verifyArchive() {
  return verifySettledTrials(archived);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified active payment confirmations after controller outages and unchanged empty controls.');
}
