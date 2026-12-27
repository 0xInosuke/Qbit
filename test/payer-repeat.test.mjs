import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyRepeatReorg } from '../lab/verify-payer-reorg.mjs';
import { verifyArchive, verifyRepeatArchive, verifyRepeatRuns } from '../lab/verify-payment-pending.mjs';

const directory = new URL('../evidence/v0.11-dev.12/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

function rejectMutations(changes, vm = false) {
  const original = read(vm ? 'repeat-vm' : 'repeat-proc');
  for (const change of changes) {
    const report = structuredClone(original);
    const row = (event, id = 'A', occurrence = 0) =>
      report.events.filter(item => item.id === id && item.event === event)[occurrence];
    change(row, report);
    assert.throws(() => verifyRepeatReorg(report, vm, 'repeat'), String(change));
  }
}

test('the two-crash reports are independent of each other and the earlier single-crash runs', () => {
  const ids = [...verifyArchive(), ...verifyRepeatArchive()];
  assert.equal(new Set(ids).size, ids.length);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    for (const [file, scenario] of [['reorg', 'late'], ['pending', 'pending']]) {
      const single = read(file + '-' + mode);
      verifyRepeatReorg(single, vm, scenario);
      assert.throws(() => verifyRepeatReorg(single, vm, 'repeat'));
      assert.throws(() => verifyRepeatReorg(read('repeat-' + mode), vm, scenario));
    }
  }
});

test('the replacement controller and payer are pinned for every new timing', () => {
  const old = read('../v0.11-dev.11/pending-proc');
  for (const name of ['pending-proc', 'repeat-proc', 'reorg-proc']) {
    const report = read(name);
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      const mixed = structuredClone(report);
      mixed.source_sha256[path] = old.source_sha256[path];
      assert.throws(() => verifyRepeatRuns(key => key === name ? mixed : read(key)));
    }
  }
});

test('the second exit must interrupt the identical unconfirmed payment on the higher-work tip', () => {
  rejectMutations([
    row => row('crash-pending').signal = 'SIGTERM',
    row => row('crash-pending').lastTip = row('crash').lastTip,
    row => row('crash-pending').noDump = false,
    row => row('crash-pending').sequence++,
    row => row('crash-pending').balance.pendingSats = 0,
    row => row('crash-pending').signedDigest = row('pending').input,
    (row, report) => report.events.splice(report.events.indexOf(row('crash-pending')), 1),
  ]);
});

test('cold startup requires no wallet, no pool dump, no peers and an unspent input', () => {
  rejectMutations([
    row => row('cold-start').wallets++,
    row => row('cold-start').pending++,
    row => row('cold-start').inputUnspent = false,
    row => row('cold-start').noDump = false,
    row => row('cold-start').networkactive = true,
    row => row('cold-start').connections = 1,
    row => row('cold-start').channels.push(row('ready', 'B').ip),
    row => row('cold-start').utxoHash = row('crash').utxoHash,
    row => row('one-peer', 'B', 1).channels = [row('ready').ip],
  ], true);
});

test('the locked wallet must insert the signed bytes once while still disconnected', () => {
  rejectMutations([
    row => row('restore-pool').networkactive = true,
    row => row('restore-pool').sequence = row('cold-start').sequence,
    row => row('restore-pool').sequence++,
    row => row('restore-pool').balance.locked = false,
    row => row('restore-pool').balance.reserve--,
    row => row('restore-pool').balance.spendableSats++,
    row => row('restore-pool').txid = row('pending').signedDigest,
    row => row('restore-pool').input = row('pending').txid,
    row => row('restore-pool').signedDigest = row('pending').input,
    row => row('restore-pool').txReceivedBytes = 1,
  ]);
});

test('the sequence counter belongs to a daemon lifetime and cannot jump at rejoin', () => {
  const report = read('repeat-proc');
  const cold = report.events.findIndex(row => row.event === 'cold-start');
  for (const row of report.events.slice(cold)) {
    if (row.id === 'A' && Object.hasOwn(row, 'sequence')) row.sequence += 10;
  }
  verifyRepeatReorg(report, false, 'repeat');
  rejectMutations([
    row => row('cold-start').sequence = 0,
    row => row('cold-start').sequence = Number.MAX_SAFE_INTEGER,
    row => row('rejoin').sequence++,
    row => row('rejoin').txSentBytes++,
    row => row('rejoin').txReceivedBytes++,
    row => row('rejoin').networkactive = false,
  ]);
});

test('the peers check the same ledger before and after rejoin and the payment settles once', () => {
  rejectMutations([
    row => row('audit 103', 'B', 2).channels.push(row('ready').ip),
    row => row('audit 103', 'B', 3).channels.pop(),
    row => row('audit 103', 'C', 2).wallet.pendingSats *= 2,
    row => row('audit 103', 'C', 3).creditedOnChain = true,
    row => row('rejoin').boot = row('ready', 'C').boot,
    row => row('audit 104').walletBlock = row('crash').lastTip,
    row => row('audit 104').balance.spendableSats -= 700_002_910,
    row => row('audit 104', 'B').utxoHash = row('restore-pool').utxoHash,
    row => row('audit 104', 'C').wallet.spendableSats *= 2,
    (_, report) => report.all_guests_powered_off = false,
  ], true);
});
