import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyResumeRuns } from '../lab/verify-payer-resume.mjs';
import {
  verifyArchive, verifyHistoricalPayerOffline, verifyPayerOffline,
} from '../lab/verify-payer-offline.mjs';

function read(revision, vm) {
  const mode = vm ? 'vm' : 'proc';
  const path = '../evidence/v0.11-dev.' + revision + '/payer-' + mode + '.json';
  return JSON.parse(readFileSync(new URL(path, import.meta.url)));
}

function rejectChanges(...changes) {
  for (const vm of [false, true]) {
    const original = read(16, vm);
    verifyPayerOffline(original, vm);
    for (const change of changes) {
      const report = structuredClone(original);
      change(report.events[11], report.events[16], report);
      assert.throws(() => verifyPayerOffline(report, vm), String(change));
    }
  }
}

test('a new payer trial cannot reuse historical payments, boots or source profiles', () => {
  const ids = verifyArchive();
  for (const vm of [false, true]) {
    const current = read(16, vm);
    const old = read(15, vm);
    ids.push(...verifyPayerOffline(current, vm));
    assert.throws(() => verifyPayerOffline(old, vm));
    assert.throws(() => verifyHistoricalPayerOffline(current, vm));
    assert.throws(() => verifyPayerOffline(current, !vm));
    for (const file of ['lab/payer-offline.py', 'lab/payer-offline-guest.mjs']) {
      const archived = structuredClone(old);
      archived.source_sha256[file] = current.source_sha256[file];
      assert.throws(() => verifyHistoricalPayerOffline(archived, vm));
      const mixed = structuredClone(current);
      mixed.source_sha256[file] = old.source_sha256[file];
      assert.throws(() => verifyPayerOffline(mixed, vm));
    }
  }
  assert.equal(new Set(ids).size, ids.length);
});

test('recovery reports require both helpers and a clean interruption before restart', () => {
  rejectChanges(
    (_, __, report) => delete report.source_sha256['lab/interrupt-recovery.mjs'],
    (_, __, report) => delete report.source_sha256['lab/payer-resume.mjs'],
    crash => delete crash.cookieCleared,
    crash => crash.cookieCleared = false,
    crash => crash.noDump = false,
    crash => crash.signal = 'SIGTERM',
    (_, __, report) => report.completed_utc = report.started_utc,
  );
});

test('all nine recovery stages are mandatory in order, with no extra data', () => {
  rejectChanges(
    (_, resume) => delete resume.recovery,
    (_, resume) => resume.recovery.shift(),
    (_, resume) => resume.recovery.pop(),
    (_, resume) => resume.recovery.splice(2, 2, 'download', 'connection'),
    (_, resume) => resume.recovery.splice(4, 2, 'wallet-load', 'inclusion'),
    (_, resume) => resume.recovery.push('status'),
    (_, resume) => resume.recovery[6] = 'ledger',
    (_, resume) => resume.recovery[7] = { phase: 'ledger', detail: 'unexpected' },
    (_, resume) => resume.error = 'unexpected',
  );
});

test('a complete recovery trace still requires a synchronized locked wallet and identical ledgers', () => {
  rejectChanges(
    (_, resume) => resume.loadedAfterSync = false,
    (_, resume) => resume.blockBytes = 0,
    (_, resume) => resume.txSentBytes++,
    (_, resume) => resume.balance.locked = false,
    (_, resume) => resume.balance.spendableSats--,
    (_, resume) => resume.pending++,
    (_, resume) => resume.connections = 0,
    (crash, resume) => resume.utxoHash = crash.utxoHash,
    (_, __, report) => report.events[18].wallet.confirmations++,
    (_, __, report) => report.events.pop(),
  );
});

const archive = name => JSON.parse(readFileSync(
  new URL('../evidence/v0.11-dev.16/' + name + '.json', import.meta.url)));

test('a repeated trial must have independent identities on both topologies', () => {
  verifyResumeRuns(archive);
  for (const mode of ['proc', 'vm']) {
    const replay = name => archive(name === 'retry-' + mode ? 'payer-' + mode : name);
    assert.throws(() => verifyResumeRuns(replay), /independent recovery trials/);
  }
});

test('the delayed fork and offline controls cannot be replaced by other reports', () => {
  for (const [target, source] of [
    ['delayed-proc', 'payer-proc'], ['delayed-vm', 'delayed-proc'],
    ['receipt', 'branch'], ['stage', 'recovery'],
  ]) {
    assert.throws(() => verifyResumeRuns(name => archive(name === target ? source : name)));
  }
  assert.throws(() => verifyResumeRuns(name => {
    const run = archive(name);
    if (name === 'change') run.binarySha256 = archive('payment').binarySha256;
    return run;
  }));
});
