import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyReturn, verifyReturnTrials } from '../lab/verify-return.mjs';

function read(name, version = 24) {
  const path = new URL(`../evidence/v0.11-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function trials(check) {
  for (const mode of ['proc', 'vm']) {
    for (const fork of ['A', 'C']) {
      const vm = mode === 'vm';
      const original = read(`fork-${fork.toLowerCase()}-${mode}`);
      verifyReturn(original, vm, fork);
      const online = fork === 'A' ? 'C' : 'A';

      function reject(change) {
        const copy = structuredClone(original);
        const row = (id, event) => {
          const match = copy.events.filter(e => e.id === id && e.event === event);
          assert.equal(match.length, 1, `Expected one ${id} ${event}`);
          return match[0];
        };
        // A bad fixture or a no-op edit must never count as a rejection.
        change(row, copy);
        assert.notDeepEqual(copy, original);
        assert.throws(() => verifyReturn(copy, vm, fork), assert.AssertionError,
          `${mode} fork ${fork}: ${change}`);
      }

      check({ original, fork, online, vm, reject });
    }
  }
}

test('only the isolated wallet can extend the competing branch', () => {
  trials(({ original, fork, online, vm, reject }) => {
    assert.throws(() => verifyReturn(original, vm, online), assert.AssertionError);
    assert.throws(() => verifyReturn(original, vm, 'B'), assert.AssertionError);
    reject(row => row(fork, 'disconnect').networkactive = true);
    reject(row => row('B', 'one-peer').connections = 2);
    reject(row => row('B', 'mine-spend').connections = 2);
    reject(row => row(online, 'first-confirmed').id = fork);
    reject(row => row(fork, 'compete').pending = 0);
    reject(row => row(fork, 'compete').networkactive = true);
    reject(row => row(fork, 'compete').chainwork = row('B', 'mine-spend').chainwork);
    reject(row => row(fork, 'reconnect').tip = row('B', 'mine-spend').tip);
    reject(row => row('B', 'rolled-back').connections = 1);
    if (vm) {
      reject(row => row('B', 'one-peer').channels = [row(fork, 'ready').ip]);
      reject(row => row(fork, 'compete').channels.push(row('B', 'ready').ip));
      reject(row => row(fork, 'reconnect').boot = row(online, 'ready').boot);
    }
  });
});

test('the active branch replaces only the return block and keeps the credit anchor', () => {
  trials(({ reject, fork, online }) => {
    reject(row => row('B', 'first-confirmed').branch.block104 = row(fork, 'compete').tip);
    reject(row => row(fork, 'compete').branch.creditBlock = row('A', 'fund').tip);
    reject(row => row('B', 'rolled-back').branch.orphan = null);
    reject(row => row(online, 'reconfirmed').branch.orphan = row(fork, 'compete').tip);
    reject(row => row(fork, 'rolled-back').branch.orphan = row('B', 'mine-spend').tip);
    reject(row => row('C', 'reconfirmed').branch.block104 = row('B', 'remine').tip);
    // A consistent report from every peer is insufficient if it reuses
    // the displaced block as the winning branch's first block.
    reject((row, run) => {
      for (const event of run.events) {
        if (event.branch && event.height >= 104) event.branch.block103 = row('B', 'mine-spend').tip;
      }
    });
  });
});

test('a reorganization cannot release the reserved input or substitute a different spend', () => {
  trials(({ reject }) => {
    for (const id of 'ABC') {
      reject(row => row(id, 'rolled-back').onChain = false);
      reject(row => row(id, 'rolled-back').available = true);
      reject(row => row(id, 'reconfirmed').onChain = true);
      reject(row => row(id, 'reconfirmed').spend.inputVout = 1);
    }
    reject(row => row('B', 'remine').pending = 1);
    reject((row, run) => {
      for (const event of run.events.filter(e => e.event === 'rolled-back')) {
        event.utxoHash = row('B', 'first-confirmed').utxoHash;
      }
    });
    reject((row, run) => {
      for (const event of run.events.filter(e => e.height >= 104 && e.spend)) {
        event.spend.signedDigest = event.credit.signedDigest;
      }
    });
  });
});

test('the return receipt rolls back while the original payment gains confirmations', () => {
  trials(({ reject, online }) => {
    reject(row => row(online, 'first-confirmed').wallet = row(online, 'rolled-back').wallet);
    reject(row => row('A', 'rolled-back').wallet.receive.payments[0].blockHeight = 103);
    reject(row => row('A', 'rolled-back').wallet.receive.confirmedSats = 250_000_000);
    reject(row => row('C', 'rolled-back').wallet.receive.payments[0].confirmations = 1);
    reject(row => row('C', 'rolled-back').wallet.receive.status = 'pending');
    reject(row => row('C', 'rolled-back').wallet.spendableSats = 700_000_000);
    reject(row => row('C', 'rolled-back').wallet.pendingSats -= row('B', 'rolled-back').spend.feeSats);
    reject(row => row('A', 'reconfirmed').wallet.receive.payments[0].blockHeight = 103);
    reject(row => row('A', 'reconfirmed').wallet.spendableSats += 250_000_000);
    reject(row => row('C', 'reconfirmed').wallet.pendingSats = row('C', 'rolled-back').wallet.pendingSats);
    reject(row => {
      const receipt = row('C', 'reconfirmed').wallet.receive;
      receipt.payments.push(receipt.payments[0]);
    });
  });
});

test('the miner replaces stale receipt locations and reads exactly the new suffix', () => {
  trials(({ reject }) => {
    reject(row => row('B', 'first-confirmed').index.peers = 2);
    reject(row => row('B', 'rolled-back').index.readBlocks = 1);
    reject(row => row('B', 'rolled-back').index.readBlocks = 3);
    reject(row => row('B', 'reconfirmed').index.readBlocks = 2);
    reject(row => row('B', 'rolled-back').index.account.sentSats = 700_000_000);
    reject(row => row('B', 'rolled-back').index.changeAccount.spendableSats = 449_997_090);
    reject(row => row('B', 'reconfirmed').index.account.txCount++);
    for (const key of ['returned', 'change']) {
      reject(row => row('B', 'rolled-back').index[key] = row('B', 'first-confirmed').index[key]);
      reject(row => row('B', 'reconfirmed').index[key].blockHash = row('B', 'mine-spend').tip);
    }
  });
});

test('a current fork trial cannot use archived source hashes or omit a rollback', () => {
  const historical = read('spend-proc', 23).source_sha256;
  trials(({ reject }) => {
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/spend-index.mjs', 'lab/spend-ledger.mjs']) {
      reject((_, run) => run.source_sha256[path] = historical[path]);
    }
    reject((row, run) => run.events.splice(run.events.indexOf(row('C', 'rolled-back')), 1));
    reject((row, run) => {
      const i = run.events.indexOf(row('B', 'remine'));
      [run.events[i], run.events[i - 1]] = [run.events[i - 1], run.events[i]];
    });
  });
});

test('the replay separates both fork roles, plain controls and independent VM boots', () => {
  const names = new Set();
  const ids = verifyReturnTrials(name => {
    assert.ok(!names.has(name));
    names.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(names.size, 22);
  for (const mode of ['proc', 'vm']) {
    for (const role of ['spend', 'fork-a', 'fork-c']) assert.ok(names.has(`${role}-${mode}-restored`));
  }
  assert.deepEqual(ids, verifyArchive());

  const replace = (name, report) => verifyReturnTrials(key => key === name ? report : read(key));
  assert.throws(() => replace('spend-proc', read('spend-proc', 23)), assert.AssertionError);
  const copy = read('fork-c-vm');
  const reused = read('fork-a-vm').events.find(row => row.id === 'B').boot;
  for (const row of copy.events) if (row.id === 'B') row.boot = reused;
  verifyReturn(copy, true, 'C');
  assert.throws(() => replace('fork-c-vm', copy), assert.AssertionError);
});
