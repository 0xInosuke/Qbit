// The return was confirmed when its journal became visible. A competing
// branch displaced that block before the replacement reader started.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedGuestVersion, checkSpendingGuest } from './verify-spend.mjs';
import { archivedSettleIds, settlementReader, verifySettle, verifySettlePrefixes } from './verify-return-settle.mjs';
import {
  archivedResumeIds, interruptedPublication, verifyResume, verifyResumeTrials,
} from './verify-return-settle-resume.mjs';

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 87 && events.every(row => row && typeof row === 'object'));
  checkSpendingGuest(trial.source_sha256, 29);
  const controller = interruptedPublication(trial, {
    reads: [82, 83], exit: 77, decision: {
      outcome: 'displaced', tipHeight: 110, confirmations: 0, pending: true,
      directorySynced: false, acknowledged: false,
    },
  });
  checkSource(controller.source_sha256, 'lab/revoked_trial.py');
  delete controller.source_sha256['lab/revoked_trial.py'];

  const saved = { height: 109, tip: events[69].tip, chainwork: 'dc'.padStart(64, '0'), pending: 0 };
  const { previous, tip, utxoHash } = events[77];
  const ids = [previous, tip, utxoHash];
  for (const value of ids) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 110, tip, chainwork: 'de'.padStart(64, '0'), pending: 1 };
  const inclusion = { height: saved.height, hash: saved.tip, previous: events[60].tip, active: false };

  // The same wallet makes the fourth fork. Use the earlier partition
  // to check each peer's own role, channel list and pending balance.
  function revoked(row, event = 'revoked') {
    return {
      ...row, event, ...active, previous, utxoHash, inclusion,
      block107: events[60].previous, orphan107: events[52].tip, feeSats: 2_910,
    };
  }
  assert.deepEqual(events[75], { ...events[58], ...saved });
  assert.deepEqual(events[76], { ...events[59], ...saved });
  assert.deepEqual(events[77], revoked(events[60], 'revoke'));
  assert.deepEqual(events[78], { ...events[61], ...active });
  // All three audits and both subsequent reader requests must agree.
  assert.deepEqual(events.slice(79, 84), events.slice(62, 67).map(row => revoked(row)));

  // Validate the real shutdown at 110 before replaying the common
  // publication at 109. Preserve boot identities and daemon exit flags.
  const halts = events.slice(84).map(row => {
    const { height, tip, chainwork, pending } = row;
    assert.deepEqual({ height, tip, chainwork, pending }, active);
    return { ...row, ...saved };
  });
  return { ids, run: { ...trial, events: [...events.slice(0, 75), ...halts], controller } };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent payment and branch observations');
  return ids;
}

export function verifyRevoked(trial, vm, fork) {
  const { run, ids } = project(trial);
  return independent([...verifySettle(run, vm, fork), ...ids]);
}

export function verifyRevokedTrials(read, suffix = '') {
  return verifyRevokedPrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyRevokedPrefixes(read, suffix) {
  const ids = verifySettlePrefixes(name => {
    const { run, ids: continuation } = read(name);
    const prefix = project(run);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedSettleIds(), ...archivedResumeIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.29/${name}.json`, import.meta.url)));
  assert.equal(archivedGuestVersion(trial.source_sha256), 29, 'Expected the original dev.29 spending scripts');
  return trial;
}

export function archivedRevokedIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyResume(readArchive(`control-${id}-proc`), false, fork));
    for (const vm of [false, true]) {
      ids.push(...verifyRevoked(readArchive(`fork-${id}-${vm ? 'vm' : 'proc'}`), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyControls(read = readArchive) {
  const ids = verifyResumeTrials(name => {
    const trial = read(name.replace('fork-', 'control-'));
    checkSpendingGuest(trial?.source_sha256, 29);
    return trial;
  }, '-proc');
  independent([...ids, ...archivedResumeIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const load = settlementReader(read);
  const ids = verifyRevokedTrials(load);
  independent([...ids, ...verifyControls(load)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified refusal of the displaced receipt at 110 and recovery of the active controls at 109.');
}
