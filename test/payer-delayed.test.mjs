import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyDelayedReorg } from '../lab/verify-payer-reorg.mjs';
import { verifyDelayedArchive, verifyDelayedRuns, verifyRepeatArchive } from '../lab/verify-payment-pending.mjs';

const directory = new URL('../evidence/v0.11-dev.13/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

function rejectMutations(mode, changes) {
  const original = read('delayed-' + mode);
  for (const change of changes) {
    const report = structuredClone(original);
    const row = (event, id = 'A', occurrence = 0) =>
      report.events.filter(item => item.id === id && item.event === event)[occurrence];
    change(row, report.events);
    assert.throws(() => verifyDelayedReorg(report, mode === 'vm', 'delayed'), String(change));
  }
}

test('offline mining uses fresh payments and branches across runs and revisions', () => {
  const ids = [...verifyRepeatArchive(), ...verifyDelayedArchive()];
  assert.equal(new Set(ids).size, ids.length);

  // A consistent ID inside a single report can still be a duplicate across runs.
  const local = read('delayed-proc').events.find(row => row.event === 'pending');
  const guest = read('delayed-vm');
  for (const row of guest.events) {
    if (row.txid) row.txid = local.txid;
  }
  verifyDelayedReorg(guest, true, 'delayed');
  assert.throws(() => verifyDelayedRuns(name => name === 'delayed-vm' ? guest : read(name)));
});

test('the same two crashes with an earlier rejoin cannot stand in for offline mining', () => {
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const early = read('repeat-' + mode);
    const delayed = read('delayed-' + mode);
    verifyDelayedReorg(early, vm, 'repeat');
    verifyDelayedReorg(delayed, vm, 'delayed');
    assert.throws(() => verifyDelayedReorg(early, vm, 'delayed'));
    assert.throws(() => verifyDelayedReorg(delayed, vm, 'repeat'));
  }
});

test('all mining timings require the current controller and payer guest together', () => {
  const old = read('../v0.11-dev.12/repeat-proc').source_sha256;
  for (const name of ['reorg-proc', 'pending-proc', 'repeat-proc', 'delayed-proc']) {
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      const mixed = read(name);
      mixed.source_sha256[path] = old[path];
      assert.throws(() => verifyDelayedRuns(key => key === name ? mixed : read(key)));
    }
  }
});

test('B mines with C as its only peer and C reports the credit before A reconnects', () => {
  rejectMutations('vm', [
    row => row('confirm', 'B', 1).connections++,
    row => row('confirm', 'B', 1).channels = [row('ready').ip],
    row => row('audit 104', 'B').channels.push(row('ready').ip),
    row => row('audit 104', 'C').wallet.confirmations = 0,
    row => row('audit 104', 'C').creditedOnChain = false,
    (row, events) => {
      const credit = events.indexOf(row('audit 104', 'C'));
      const pending = events.indexOf(row('still-pending'));
      [events[credit], events[pending]] = [events[pending], events[credit]];
    },
  ]);
});

test('the isolated payer retains the original pending debit at height 103', () => {
  rejectMutations('vm', [
    row => row('still-pending').networkactive = true,
    row => row('still-pending').connections++,
    row => row('still-pending').channels.push(row('ready', 'B').ip),
    row => row('still-pending').boot = row('ready', 'C').boot,
    row => row('still-pending').tip = row('audit 104', 'B').tip,
    row => row('still-pending').utxoHash = row('audit 104', 'B').utxoHash,
    row => row('still-pending').pending = 0,
    row => row('still-pending').signedDigest = row('pending').input,
    row => row('still-pending').balance = row('audit 104').balance,
    row => row('still-pending').balance.locked = false,
    (row, events) => events.splice(events.indexOf(row('still-pending')), 1),
  ]);
});

test('only the incoming block removes the restored pool entry, exactly once', () => {
  rejectMutations('proc', [
    row => row('still-pending').sequence++,
    row => row('catch-up').sequence--,
    row => row('catch-up').sequence++,
    row => row('catch-up').pending = 1,
    row => {
      row('cold-start').sequence = Number.MAX_SAFE_INTEGER - 1;
      row('restore-pool').sequence = row('still-pending').sequence = Number.MAX_SAFE_INTEGER;
      row('catch-up').sequence = Number.MAX_SAFE_INTEGER + 1;
    },
  ]);
});

test('A downloads the block from B without exchanging another transaction message', () => {
  rejectMutations('vm', [
    row => row('catch-up').channels = [row('ready', 'C').ip],
    row => row('catch-up').networkactive = false,
    row => row('catch-up').blockBytes = 0,
    row => row('catch-up').blockBytes = 0.5,
    row => row('catch-up').txSentBytes++,
    row => row('catch-up').txReceivedBytes++,
    row => row('audit 104').txSentBytes++,
    row => row('audit 104', 'B', 1).channels.pop(),
  ]);
});

test('the payer catches up to the same ledger with one debit and one credit', () => {
  rejectMutations('proc', [
    row => row('catch-up').txid = row('pending').input,
    row => row('catch-up').input = row('pending').signedDigest,
    row => row('catch-up').walletBlock = row('crash').lastTip,
    row => row('catch-up').balance.spendableSats -= 700_002_910,
    row => row('catch-up').balance.pendingSats = row('still-pending').balance.pendingSats,
    row => row('catch-up').utxoHash = row('still-pending').utxoHash,
    row => row('audit 104', 'B', 1).oldInputOnChain = true,
    row => row('audit 104', 'C', 1).wallet.spendableSats *= 2,
    row => row('audit 104', 'C', 1).tip = row('still-pending').tip,
    (row, events) => events.splice(events.indexOf(row('audit 104', 'B', 1)), 1),
  ]);
});
