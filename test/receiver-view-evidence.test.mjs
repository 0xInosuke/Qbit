import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyCurrentRequests, verifyRequests } from '../lab/verify-requests.mjs';
import { verifyArchive, verifyReceiverTrials, verifyReceiverView } from '../lab/verify-receiver-view.mjs';

function read(name, revision = 22) {
  const path = new URL('../evidence/v0.11-dev.' + revision + '/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(path));
}

function eachReceiver(check) {
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const run = read('receiver-' + mode);
    verifyReceiverView(run, vm);
    function reject(change) {
      const copy = structuredClone(run);
      const row = (event, id = 'C') => copy.events.find(item => item.id === id && item.event === event);
      change(row, copy);
      assert.throws(() => verifyReceiverView(copy, vm), assert.AssertionError, String(change));
    }
    check({ reject, run, mode, vm });
  }
}

test('only the six receiver checkpoints may report local HTTP observations', () => {
  eachReceiver(({ reject }) => {
    for (const step of ['backup', 'audit 101', 'audit 102', 'restore', 'audit 103', 'audit 104']) {
      reject(row => delete row(step).viewer);
    }
    reject(row => row('ready').viewer = row('backup').viewer);
    reject(row => row('audit 104', 'B').viewer = row('audit 104').viewer);
    reject(row => row('restore').viewer.extra = true);
    reject(row => row('audit 101').viewer.peers++);
    reject(row => row('audit 104').viewer.stale = true);
    reject(row => row('audit 103').viewer.walletLocked = null);
  });
});

test('failure exposes only the preceding tip with no request, receipt or signing state', () => {
  eachReceiver(({ reject }) => {
    reject(row => row('backup').viewer.fallback = row('audit 101').viewer.fallback);
    reject(row => row('audit 101').viewer.fallback = null);
    reject(row => row('restore').viewer.fallback.stale = false);
    reject(row => row('restore').viewer.fallback.walletLocked = true);
    reject(row => row('audit 103').viewer.fallback.receipts = row('restore').wallet.receipts);
    reject(row => row('audit 103').viewer.fallback.requestHidden = false);
    reject(row => row('audit 103').viewer.fallback.receive = row('restore').wallet.receive);
    reject(row => row('audit 103').viewer.fallback.tip = row('audit 103').tip);
    reject(row => row('audit 104').viewer.fallback = row('audit 103').viewer.fallback);
  });
});

test('equal-value requests stay separate and the restored session rejects its predecessor', () => {
  eachReceiver(({ reject }) => {
    reject(row => row('backup').viewer.paid = row('backup').viewer.unpaid);
    reject(row => row('audit 101').viewer.separateSessions = false);
    reject(row => row('audit 102').viewer.unpaid.saved = false);
    reject(row => row('restore').viewer.previousSessionRejected = false);
    reject(row => delete row('restore').viewer.previousSessionRejected);
    reject(row => row('audit 103').viewer.previousSessionRejected = true);
    reject(row => row('audit 103').viewer.paid.address = row('ready').requests[1].address);
    reject(row => row('audit 104').viewer.unpaid.payments = row('audit 104').viewer.paid.payments);
  });
});

test('the restored wallet, active branch and explorer agree on one spendable output', () => {
  eachReceiver(({ reject }) => {
    reject(row => row('restore').viewer.paid.payments[0].vout++);
    reject(row => row('audit 103').viewer.paid = row('restore').viewer.paid);
    reject(row => row('audit 103').viewer.tip = row('restore').tip);
    reject(row => row('audit 103').viewer.pendingSats--);
    reject(row => row('audit 103', 'B').index.removedHash = row('audit 103').tip);
    reject(row => row('audit 104').viewer.spendableSats *= 2);
    reject(row => row('audit 104').viewer.paid.payments.push(row('restore').wallet.receive.payments[0]));
    reject(row => {
      // Matching copies of the same false credit must still fail the independent ledger replay.
      const paid = row('audit 104');
      paid.wallet.receive.confirmedSats *= 2;
      paid.viewer.paid.confirmedSats *= 2;
    });
    reject(row => row('audit 104', 'B').index.receipts++);
  });
});

test('receiver replay binds its viewer, reader and browser files and rejects historical inputs', () => {
  eachReceiver(({ mode, vm, run, reject }) => {
    const old = read(mode, 3);
    verifyRequests(old, vm);
    assert.throws(() => verifyCurrentRequests(old, vm));
    assert.throws(() => verifyReceiverView(old, vm));
    assert.throws(() => verifyRequests(run, vm));
    for (const file of ['lab/receiver-view-guest.mjs', 'lab/receiver-view.mjs', 'wallet/server.mjs',
      'wallet/rpc.mjs', 'wallet/snapshot.mjs', 'wallet/public/app.js', 'shared/viewer-http.mjs']) {
      reject((_row, copy) => delete copy.source_sha256[file]);
    }
    reject((_row, copy) => {
      for (const file of ['lab/requests.py', 'lab/requests-guest.mjs']) {
        copy.source_sha256[file] = old.source_sha256[file];
      }
    });
  });
});

test('plain request replay accepts either complete source pair and rejects mixed revisions', () => {
  eachReceiver(({ mode, vm, run }) => {
    const old = read(mode, 3);
    const plain = {
      ...run,
      events: run.events.map(({ viewer, ...event }) => event),
      source_sha256: Object.fromEntries(Object.keys(old.source_sha256).map(path => [path, run.source_sha256[path]])),
    };
    assert.deepEqual(verifyRequests(plain, vm), verifyCurrentRequests(plain, vm));
    for (const file of ['lab/requests.py', 'lab/requests-guest.mjs']) {
      const mixed = structuredClone(plain);
      mixed.source_sha256[file] = old.source_sha256[file];
      assert.throws(() => verifyRequests(mixed, vm), assert.AssertionError);
    }
  });
});

test('restored checks require both receiving trials and reject reused guest identities', () => {
  const seen = new Set();
  const ids = verifyReceiverTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(seen.size, 24);
  for (const mode of ['proc', 'vm']) assert.ok(seen.has('receiver-' + mode + '-restored'));
  assert.deepEqual(ids, verifyArchive());

  for (const other of [read('cold-vm'), read('vm', 3)]) {
    const receiver = read('receiver-vm');
    const reused = other.events.find(row => row.id === 'C').boot;
    for (const row of receiver.events) if (row.id === 'C') row.boot = reused;
    verifyReceiverView(receiver, true);
    assert.throws(() => verifyReceiverTrials(name => name === 'receiver-vm' ? receiver : read(name)),
      /independent receiver and payer/);
  }
});
