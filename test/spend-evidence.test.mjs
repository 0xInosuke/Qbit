import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifySpend, verifySpendTrials } from '../lab/verify-spend.mjs';

function read(name) {
  const path = new URL('../evidence/v0.11-dev.23/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(path));
}

function eachTrial(check) {
  for (const mode of ['proc', 'vm']) {
    const run = read('spend-' + mode);
    const vm = mode === 'vm';
    verifySpend(run, vm);
    function reject(change) {
      const copy = structuredClone(run);
      const row = (id, event) => copy.events.find(item => item.id === id && item.event === event);
      change(row, copy);
      assert.throws(() => verifySpend(copy, vm), assert.AssertionError, String(change));
    }
    check(reject, vm);
  }
}

test('spend records bind the exact build, topology, event order and public fields', () => {
  eachTrial((reject, vm) => {
    reject((_, run) => run.daemon_sha256 = 'a'.repeat(64));
    reject((_, run) => run.completed_utc = run.started_utc);
    reject((_, run) => run.extra = true);
    reject((_, run) => run.source_sha256.extra = 'b'.repeat(64));
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/spend-index.mjs',
      'lab/spend-ledger.mjs', 'native/receipt.mjs', 'wallet/receive.mjs', 'core/p2p-node.mjs']) {
      reject((_, run) => delete run.source_sha256[path]);
    }
    reject((_, run) => run.events.push(run.events.at(-1)));
    reject((_, run) => run.events.splice(8, 2, run.events[9], run.events[8]));
    reject(row => row('C', 'restore').backupDigest = 'unexpected');
    reject(row => row('A', 'settled').wallet.extra = true);
    reject(row => row('B', 'credited').walletCount = 1);
    reject(row => row('C', 'ready').connections = 0);
    reject(row => row('A', 'connected').connections = 2);
    reject(row => row('C', 'halt').daemonStopped = false);
    if (vm) {
      reject((_, run) => run.all_guests_powered_off = false);
      reject(row => row('A', 'credited').boot = row('B', 'credited').boot);
      reject(row => row('C', 'restore').channels.push(row('A', 'ready').ip));
    } else {
      reject((_, run) => run.clean_shutdown = false);
      reject(row => row('B', 'ready').endpoint = row('A', 'ready').endpoint);
    }
  });
});

test('the restored wallet must spend the original output with exact fees and separate change', () => {
  eachTrial(reject => {
    reject(row => row('C', 'ready').backupCreated = false);
    for (const key of ['originalUnloaded', 'backupUnchanged', 'restoredIntoNewWallet', 'walletLocked']) {
      reject(row => delete row('C', 'restore')[key]);
    }
    reject(row => row('C', 'restore').credit.signedDigest = 'a'.repeat(64));
    reject(row => row('B', 'settled').spend.signedDigest = 'b'.repeat(64));
    // Even unanimous but inconsistent accounting across the three nodes must fail.
    for (const change of [
      row => row.spend.inputTxid = row.credit.inputTxid,
      row => row.spend.inputVout = 1,
      row => row.spend.changeAddress = row.credit.changeAddress,
      row => row.spend.signedDigest = row.credit.signedDigest,
      row => row.spend.vsize--,
      row => { row.spend.feeSats++; row.spend.changeSats--; },
      row => { row.spend.amountSats--; row.spend.changeSats++; },
    ]) {
      reject((_, run) => run.events.filter(row => row.spend).forEach(change));
    }
    reject((_, run) => run.events.filter(row => row.credit).forEach(row => row.credit.changeSats++));
  });
});

test('both relays preserve traffic counters, chain state and the pool reservation', () => {
  eachTrial(reject => {
    reject(row => row('A', 'credit-pending').txSentBytes = 0);
    reject(row => row('C', 'restore').txReceivedBytes = 0);
    reject(row => row('B', 'spend-pending').txReceivedBytes--);
    reject(row => row('A', 'settled').txReceivedBytes++);
    reject(row => row('C', 'settled').txSentBytes++);
    reject(row => row('C', 'credit-pending').onChain = true);
    reject(row => row('C', 'credited').verified = false);
    reject(row => row('B', 'spend-pending').available = true);
    reject(row => row('A', 'spend-pending').onChain = false);
    reject(row => row('C', 'settled').onChain = true);
    reject(row => row('B', 'settled').chainwork = row('B', 'credited').chainwork);
    reject((row, run) => {
      for (const item of run.events.filter(item => item.event === 'spend-pending')) {
        item.utxoHash = row('B', 'settled').utxoHash;
      }
    });
  });
});

test('a paid request survives the debit while each wallet tracks only its own inventory', () => {
  eachTrial(reject => {
    reject(row => row('A', 'credit-pending').wallet.pendingSats++);
    reject(row => row('A', 'credited').wallet.receive.status = 'confirmed');
    reject(row => row('C', 'restore').wallet.receive.payments.pop());
    reject(row => row('C', 'spend-pending').wallet.spendableSats = 700_000_000);
    reject(row => row('C', 'spend-pending').wallet.pendingSats = -700_000_000);
    reject(row => row('A', 'spend-pending').wallet.receive.pendingSats = 0);
    reject(row => row('C', 'settled').wallet.receive.confirmedSats = 0);
    reject(row => row('C', 'settled').wallet.receive.payments[0].confirmations--);
    reject(row => row('A', 'settled').wallet.receive.payments[0].vout = 1);
    reject(row => row('A', 'settled').wallet.spendableSats -= 250_000_000);
    reject(row => row('C', 'settled').wallet.spendableSats += 700_000_000);
  });
});

test('the index preserves receipt history and reads only newly mined blocks', () => {
  eachTrial(reject => {
    for (const event of ['credit-pending', 'credited', 'spend-pending', 'settled']) {
      reject(row => row('B', event).index.readBlocks++);
    }
    reject(row => row('B', 'credited').index.stale = true);
    reject(row => row('B', 'spend-pending').index.account.pendingSats = -250_000_000);
    reject(row => row('B', 'spend-pending').index.account.spendableSats = 700_000_000);
    reject(row => row('B', 'spend-pending').index.changeAccount.pendingSats = 0);
    reject(row => row('B', 'settled').index.credit.blockHash = row('B', 'settled').tip);
    reject(row => row('B', 'settled').index.account.sentSats = 250_000_000);
    reject(row => row('B', 'settled').index.account.receivedSats = 0);
    reject(row => row('B', 'settled').index.returned.vout = 1);
    reject(row => row('B', 'settled').index.change = null);
    reject(row => row('B', 'settled').index.changeAccount.balanceSats++);
  });
});

test('restored replay requires every control and independent receiver and spend runs', () => {
  const seen = new Set();
  const ids = verifySpendTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(seen.size, 20);
  for (const trial of ['receiver-proc', 'receiver-vm', 'spend-proc', 'spend-vm']) {
    assert.ok(seen.has(trial + '-restored'));
  }
  assert.deepEqual(ids, verifyArchive());

  const spend = read('spend-vm');
  const reused = read('receiver-vm').events.find(row => row.id === 'B').boot;
  for (const row of spend.events) if (row.id === 'B') row.boot = reused;
  verifySpend(spend, true);
  assert.throws(() => verifySpendTrials(name => name === 'spend-vm' ? spend : read(name)),
    /independent spend and receiver/);
});
