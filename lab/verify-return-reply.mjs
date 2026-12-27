// The sender cannot infer delivery from a missing reply. Replay the original
// payment through the empty miner's independent receipt and final block.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyArchivedReplySpend, verifyCurrentRelay, verifyLostReplySpend } from './verify-spend.mjs';
import { verifyResume } from './verify-return-resume.mjs';
import { verifyArchive as twiceIds } from './verify-return-twice.mjs';
import { verifyArchive as relayIds } from './verify-return-relay.mjs';
import { verifyArchive as lateIds } from './verify-return-late.mjs';

const modes = ['single', 'double', 'control'];
const report = path => JSON.parse(readFileSync(new URL('../evidence/' + path + '.json', import.meta.url)));

function previousIds() {
  // Each archive verifies its predecessors but returns only its own IDs.
  // The twice suite also checks the dev.1 interoperability record.
  const { credit, spend, tip, utxoHash } = report('v0.12-dev.1/interop').network;
  return [
    ...verifyResume(report('v0.12-dev.1/confirmed-vm'), true, 'confirmed'),
    credit.txid, spend.txid, tip, utxoHash, ...twiceIds(), ...relayIds(), ...lateIds(),
  ];
}

function checkReply(run, vm, mode, verify) {
  assert.ok(modes.includes(mode), 'Unknown reply scenario');
  const ids = verify(run, vm, mode !== 'single', mode !== 'control');
  const sent = run.events.find(row => row.event === 'relay-sent');
  assert.equal(sent.announcement, 'retry', 'The trial must complete one retry');
  return ids;
}

export function verifyReply(run, vm, mode) {
  return checkReply(run, vm, mode, verifyArchivedReplySpend);
}

export function verifyCurrentReply(run, vm, mode) {
  return checkReply(run, vm, mode, (run, vm, twice, lost) =>
    lost ? verifyLostReplySpend(run, vm, twice) : verifyCurrentRelay(run, vm, twice));
}

function collectIds(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    for (const mode of modes) {
      const run = read(mode + '-' + topology + suffix);
      ids.push(...verify(run, topology === 'vm', mode));
    }
  }
  return ids;
}

export function verifyReplyTrials(read, suffix = '') {
  const ids = collectIds(read, suffix, verifyReply);
  const all = [...previousIds(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected independent lost reply and control trials');
  return ids;
}

export function verifyArchive() {
  return verifyReplyTrials(name => report('v0.12-dev.5/' + name));
}

export function assertFreshReplyIds(ids) {
  const old = collectIds(name => report('v0.12-dev.5/' + name), '', verifyReply);
  const all = [...previousIds(), ...old, ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected fresh trials independent of prior recovery runs');
}

export function verifyCurrentReplyTrials(read, suffix = '') {
  const ids = collectIds(read, suffix, verifyCurrentReply);
  assertFreshReplyIds(ids);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified a single retry, unknown delivery and eventual miner receipt on both topologies.');
}
