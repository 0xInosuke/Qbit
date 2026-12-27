// Reconstruct B's confirmation from the pending return at 112. A retry
// may acknowledge the same file only after both peers confirm it again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedCheckIds, verifyCheck, verifyCheckPrefixes } from './verify-return-renew-check.mjs';
import { archivedGuestVersion, checkSpendingGuest } from './verify-spend.mjs';

// Each caller fixes when B mines and when the readers start, independently
// of the log. All schedules keep the same journal entry for block 113.
const duringRecovery = { mode: 'reconfirm', minedAt: 119, reads: [117, 118, 123, 124] };

function checkJournal(trial, control, schedule) {
  const controller = structuredClone(trial.controller);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  for (const path of ['lab/reconfirm_trial.py', 'lab/payment_reconfirm.py']) {
    checkSource(controller.source_sha256, path);
    delete controller.source_sha256[path];
  }

  const { events } = trial;
  const { txid, signedDigest } = events[110];
  const record = { version: 1, state: 'confirmed', txid, signedDigest };
  const old = journalHash({ ...record, height: 111, blockHash: events[99].tip });
  const starts = controller.supervisor.starts.splice(10);
  const steps = controller.steps.splice(12);
  function checkAttempt(index, reads, before, after, exit) {
    assert.deepEqual(starts[index], { mode: schedule.mode, journalSha256: before, reads, exit });
    assert.deepEqual(steps[index], {
      reads, exit, state: 'confirmed', beforeSha256: before, afterSha256: after,
    });
  }
  assert.equal(starts.length, control ? 1 : 2);
  assert.equal(steps.length, starts.length);
  if (control) {
    checkAttempt(0, [117, 118, 119, 120], old, old, 77);
    // The earlier refusal is fully checked by the common prefix verifier.
    assert.deepEqual(controller.reconfirmation, {
      first: controller.retry, retry: null, audit: [121, 122, 123],
    });
  } else {
    const current = journalHash({ ...record, height: 113, blockHash: events[schedule.minedAt].tip });
    assert.notEqual(current, old);
    checkAttempt(0, schedule.reads, old, current, 0);
    const audit = events.length - 6; // Three final observations, then three halts.
    checkAttempt(1, [audit - 2, audit - 1], current, current, 0);
    const receipt = { height: 113, journalSha256: current, directorySynced: true, acknowledged: true };
    assert.deepEqual(controller.reconfirmation, {
      first: { ...receipt, outcome: 'replaced', sameFile: false },
      retry: { ...receipt, outcome: 'reused', sameFile: true },
      audit: [audit, audit + 1, audit + 2],
    });
  }
  delete controller.reconfirmation;
  return controller;
}

function checkConfirmation(events, { minedAt, checkDescendants }) {
  const { tip } = events[minedAt];
  const { utxoHash } = events[minedAt + 2];
  const ids = [tip, utxoHash];
  for (const value of ids) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 113, tip, chainwork: 'e4'.padStart(64, '0'), pending: 0 };
  assert.deepEqual(events[minedAt], { ...events[99], event: 'mine-reconfirmation', ...active });

  // The new block spends the same input. Restore the balances at 111
  // while keeping the winning branch and inactive inclusion from 112.
  const confirmed = events.slice(109, 112).map((row, index) => ({
    ...row, ...active, event: 'return-confirmed', previous: row.tip, utxoHash,
    tipTransactions: 2, confirmations: 1,
    ...(row.id !== 'B' && {
      spendableSats: events[100 + index].spendableSats, pendingSats: 0, walletConfirmations: 1,
    }),
    ...(row.id === 'C' && { debit: { ...events[102].debit, blockHash: tip } }),
  }));
  assert.deepEqual(events.slice(minedAt + 1, minedAt + 4), confirmed);
  if (checkDescendants) {
    const extension = checkDescendants(events, confirmed);
    return { active: extension.active, ids: [...ids, ...extension.ids] };
  }
  const pair = [confirmed[1], events[113].id === 'A' ? confirmed[0] : confirmed[2]];
  if (minedAt === 117) assert.deepEqual(events.slice(121, 123), pair);
  assert.deepEqual(events.slice(123, 130), [...pair, ...pair, ...confirmed]);
  return { active, ids };
}

export function projectReconfirmation(trial, control, schedule = duringRecovery) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === (control ? 127 : schedule.eventCount ?? 133));
  assert.ok(events.every(row => row && typeof row === 'object'));
  checkSpendingGuest(trial.source_sha256, 34);
  const controller = checkJournal(trial, control, schedule);
  const pending = { height: 112, tip: events[110].tip, chainwork: 'e2'.padStart(64, '0'), pending: 1 };
  if (control || schedule.minedAt === 119) assert.deepEqual(events.slice(117, 119), events.slice(112, 114));
  if (control) assert.deepEqual(events.slice(119, 124), events.slice(112, 117));
  const { active, ids } = control ? { active: pending, ids: [] } : checkConfirmation(events, schedule);

  // Validate the final branch before replaying the refusal at 112. Keep
  // the observed identities, channels and shutdown results of all peers.
  const halts = events.slice(-3).map(row => {
    const { height, tip, chainwork, pending: count } = row;
    assert.deepEqual({ height, tip, chainwork, pending: count }, active);
    return { ...row, ...pending };
  });
  const prefix = [...events.slice(0, 117), ...halts];
  return { run: { ...trial, events: prefix, controller }, ids };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent reconfirmation observations');
  return ids;
}

export function verifyReconfirm(trial, vm, fork, control = false) {
  const { run, ids } = projectReconfirmation(trial, control);
  return independent([...verifyCheck(run, vm, fork), ...ids]);
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.34/${name}.json`, import.meta.url)));
  assert.equal(archivedGuestVersion(trial.source_sha256), 34, 'Expected the original dev.34 spending scripts');
  return trial;
}

export function recoveryArchiveIds(read, verify) {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verify(read(`control-${id}-proc`), false, fork, true));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verify(read(name), vm, fork));
    }
  }
  return independent(ids);
}

export function archivedReconfirmIds() {
  return recoveryArchiveIds(readArchive, verifyReconfirm);
}

export function verifyReconfirmTrials(read, suffix = '') {
  const ids = verifyCheckPrefixes(name => projectReconfirmation(read(name), false), suffix);
  independent([...ids, ...archivedCheckIds()]);
  return ids;
}

export function verifyControls(read = readArchive) {
  const ids = verifyCheckPrefixes(name => projectReconfirmation(read(name.replace('fork-', 'control-')), true), '-proc');
  independent([...ids, ...archivedCheckIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const ids = verifyReconfirmTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified a single receipt replacement and retry at 113 and withheld pending controls at 112.');
}
