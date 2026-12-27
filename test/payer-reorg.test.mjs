import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyPayerReorg } from '../lab/verify-payer-reorg.mjs';

function rejects(changes, vm = false) {
  const path = '../evidence/v0.11-dev.10/reorg-' + (vm ? 'vm' : 'proc') + '.json';
  const report = JSON.parse(readFileSync(new URL(path, import.meta.url)));
  for (const change of changes) {
    const copy = structuredClone(report);
    const row = (id, event, occurrence = 0) =>
      copy.events.filter(entry => entry.id === id && entry.event === event)[occurrence];
    change(row, copy);
    assert.throws(() => verifyPayerReorg(copy, vm), String(change));
  }
}

test('process and VM reorg reports record independent payments, forks and clean shutdowns', () => {
  verifyArchive();
});

test('relay, confirmation on the losing tip and a subsequent payer crash are mandatory', () => {
  rejects([
    row => row('C', 'pending').signedDigest = row('A', 'pending').input,
    row => row('B', 'pending').txReceivedBytes--,
    row => row('C', 'disconnect').networkactive = true,
    row => row('B', 'one-peer').connections++,
    row => row('A', 'audit 102').balance.spendableSats--,
    row => row('A', 'audit 102').walletBlock = row('A', 'fund').tip,
    row => row('A', 'crash').signal = 'SIGTERM',
    row => row('A', 'crash').noDump = false,
    row => row('A', 'crash').lastTip = row('C', 'compete').tip,
    row => row('A', 'crash').utxoHash = row('B', 'audit 103').utxoHash,
    (row, run) => run.events.splice(run.events.indexOf(row('A', 'audit 102')), 1),
  ]);
});

test('the higher-work branch must roll back the payment and restore the same signed transaction', () => {
  rejects([
    row => row('C', 'compete').chainwork = row('B', 'audit 102').chainwork,
    row => row('C', 'compete').connections++,
    row => row('C', 'compete').signedDigest = row('A', 'pending').txid,
    row => row('B', 'audit 103').oldInputOnChain = false,
    row => row('B', 'audit 103').creditedOnChain = true,
    row => row('B', 'audit 103').pending = 0,
    row => row('C', 'audit 103').wallet.spendableSats++,
    row => row('C', 'audit 103').utxoHash = row('A', 'crash').utxoHash,
    row => row('B', 'confirm', 1).connections++,
    row => row('C', 'audit 104').wallet.confirmations++,
    row => row('C', 'audit 104').wallet.pendingSats++,
  ]);
});

test('recovery requires block download before wallet load and only one debit on the new branch', () => {
  rejects([
    row => row('A', 'resume').blockBytes = 0,
    row => row('A', 'resume').loadedAfterSync = false,
    row => row('A', 'resume').txSentBytes++,
    row => row('A', 'resume').input = row('B', 'audit 104').txid,
    row => row('A', 'resume').previousTip = row('C', 'compete').tip,
    row => row('A', 'resume').replacedBy = row('A', 'crash').lastTip,
    row => row('A', 'resume').oldDepth = 1,
    row => row('A', 'resume').walletBlock = row('A', 'crash').lastTip,
    row => row('A', 'resume').balance.locked = false,
    row => row('A', 'resume').balance.reserve--,
    row => row('A', 'resume').balance.spendableSats--,
    row => row('A', 'resume').balance.pendingSats++,
    row => row('B', 'audit 104', 1).utxoHash = row('A', 'crash').utxoHash,
    row => row('C', 'audit 104', 1).wallet.spendableSats *= 2,
    row => row('B', 'halt').daemonStopped = false,
    (row, run) => run.events.push(row('A', 'resume')),
  ]);
});

test('isolated reorg evidence pins source files, topology and the authenticated links on each branch', () => {
  rejects([
    (row, run) => delete run.source_sha256['lab/payer-reorg.py'],
    (row, run) => delete run.source_sha256['lab/payer-reorg-guest.mjs'],
    (row, run) => run.daemon_sha256 = row('A', 'resume').txid,
    (row, run) => run.completed_utc = run.started_utc,
    (row, run) => run.all_guests_powered_off = false,
    row => row('C', 'ready').peers.reverse(),
    row => row('C', 'compete').channels.push(row('B', 'ready').ip),
    row => row('B', 'audit 103').channels = [row('A', 'ready').ip],
    row => row('A', 'resume').boot = row('B', 'ready').boot,
    row => row('B', 'audit 104', 1).channels.pop(),
    row => row('C', 'halt').extra = 'unexpected',
  ], true);
});
