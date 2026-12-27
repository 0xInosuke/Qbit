import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { archivedRevokedIds, verifyRevoked, verifyRevokedTrials } from '../lab/verify-return-revoked.mjs';
import { verifyArchive, verifyControls, verifyPool, verifyPoolTrials } from '../lab/verify-return-pool.mjs';

function read(name, version = 30) {
  const path = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(change) {
        const trial = structuredClone(original);
        change(trial.events, trial);
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyPool(trial, vm, fork), assert.AssertionError, String(change));
      }
      check(reject, { name, original, vm, fork });
    }
  }
}

test('both wallets must disconnect before B loses the exact pending transaction at 110', () => {
  cases((reject, { vm }) => {
    reject(events => events[84].id = 'C');
    reject(events => events[85].connections = 1);
    reject(events => events[86].networkactive = true);
    reject(events => events[86].signal = 'SIGTERM');
    reject(events => events[86].cookieCleared = false);
    reject(events => events[86].noDump = false);
    reject(events => events[86].lastTip = events[69].tip);
    reject(events => events[86].txid = events[39].credit.txid);
    reject(events => events[86].signedDigest = events[39].credit.signedDigest);
    reject(events => events[86].sequence++);
    if (vm) reject(events => events[86].boot = events[85].boot);
  });
});

test('a fresh B must have the same ledger and an empty pool both before and after C connects', () => {
  cases((reject, { vm }) => {
    for (const field of ['verified', 'inputUnspent', 'outputsAbsent', 'noDump']) {
      reject(events => events[87][field] = false);
    }
    reject(events => events[87].walletCount = 1);
    reject(events => events[87].utxoHash = events[71].utxoHash);
    reject(events => events[87].connections = 1);
    reject(events => events[88].id = 'A');
    reject(events => events[89].sequence = 2);
    reject(events => events[89].pending = 1);
    reject(events => events[89].txid = events[86].txid);
    reject(events => events[89].txReceivedBytes = 5_428);
    reject(events => events.splice(89, 1));
    if (vm) reject(events => events[89].channels = ['10.17.17.1']);
    else reject(events => events[87].channels = []);
  });
});

test('C previews without sending and requests one announcement of the original signed bytes while locked', () => {
  cases(reject => {
    for (const [field, value] of Object.entries({
      previewOnly: false, announced: false, peers: 2, sendCalls: 2, walletLocked: false,
      feeSats: 5_820, amountSats: 250_000_001, vsize: 1_456,
    })) {
      reject(events => events[90][field] = value);
    }
    for (const field of ['txid', 'signedDigest']) {
      reject(events => {
        for (const index of [86, 90, 91, 92]) events[index][field] = events[39].credit[field];
      });
    }
  });
});

test('only a matching miner receipt and one transfer on the pinned link allow A to rejoin', () => {
  cases((reject, { vm }) => {
    reject(events => events[91].sequence = 3);
    reject(events => events[91].pending = 0);
    reject(events => events[91].connections = 2);
    reject(events => events[91].txSentBytes = 5_428);
    reject(events => events[91].samePeer = false);
    reject(events => events[92].delivery = 'received');
    reject(events => events[92].samePeer = false);
    reject(events => events[92].txReceivedBytes = 5_428);
    reject(events => events[91].txReceivedBytes = events[92].txSentBytes = 10_856);
    reject(events => events.splice(91, 0, events.splice(93, 1)[0]));
    reject(events => events[94].pendingSats = 0);
    reject(events => events[95].inclusion.active = true);
    reject(events => events[96].walletConfirmations = 1);
    if (vm) reject(events => events[92].channels = []);
  });
});

test('all three peers must confirm the original return once on the child of the active 110', () => {
  cases(reject => {
    reject(events => events[97].id = 'A');
    reject(events => events[97].chainwork = events[80].chainwork);
    reject(events => events.slice(98, 101).forEach(row => row.previous = events[69].tip));
    reject(events => events.slice(98, 101).forEach(row => row.utxoHash = events[80].utxoHash));
    reject(events => events.slice(98, 101).forEach(row => row.tipTransactions = 3));
    reject(events => events.slice(98, 101).forEach(row => row.signedDigest = events[39].credit.signedDigest));
    reject(events => events[98].spendableSats -= 2_910);
    reject(events => events[99].confirmations = 2);
    reject(events => events[100].pendingSats = 449_997_090);
    for (const field of ['sends', 'debitSats', 'feeSats', 'changeSats', 'confirmations']) {
      reject(events => events[100].debit[field]++);
    }
    reject(events => events[100].debit.blockHash = events[69].tip);
    reject(events => delete events[100].debit);
  });
});

test('a miner restart preserves the refusal, the guest identity and the real terminal state', () => {
  cases((reject, { original, vm, fork }) => {
    const copy = structuredClone(original);
    verifyPool(original, vm, fork);
    assert.deepEqual(original, copy);
    assert.throws(() => verifyPool(original, !vm, fork), assert.AssertionError);
    assert.throws(() => verifyRevoked(original, vm, fork), assert.AssertionError);
    reject((_, trial) => trial.controller.resume.acknowledged = true);
    reject((_, trial) => trial.controller.settlement.journalSha256 = trial.events[97].tip);
    reject(events => events[101].tip = events[80].tip);
    reject(events => events[102].pending = 1);
    reject(events => events[103].daemonStopped = false);
    if (vm) reject(events => {
      for (const row of events.slice(87)) if (row.id === 'B') row.boot = events[88].boot;
    });
  });
});

test('the previous guest can attest to a refusal but cannot attest to recovery after pool loss', () => {
  const guest = 'lab/spend-guest.mjs';
  cases((reject, { name, vm, fork }) => {
    const prior = read(name, 29);
    verifyRevoked(prior, vm, fork);
    reject((_, trial) => trial.source_sha256[guest] = prior.source_sha256[guest]);
    reject((_, trial) => delete trial.controller.source_sha256['lab/pool_trial.py']);
    reject((_, trial) => {
      trial.controller.source_sha256['lab/pool_trial.py'] = prior.controller.source_sha256['lab/revoked_trial.py'];
    });
    reject((_, trial) => delete trial.controller.source_sha256['lab/revoked_trial.py']);
  });
  assert.throws(() => verifyControls(() => read('fork-a-proc', 29)), /spend-guest/);
  const mixed = name => name === 'fork-a-proc' ? read(name, 29) : read('control-c-proc');
  assert.throws(() => verifyRevokedTrials(mixed, '-proc'), /Mixed settlement script revisions/);
});

test('new blocks and ledger digests must be independent of historical refusals and controls', () => {
  const ids = verifyArchive();
  assert.equal(new Set(ids).size, ids.length);
  const prior = new Set(archivedRevokedIds());
  const reused = read('control-c-proc', 29).events[71].utxoHash;
  assert.ok(prior.has(reused));
  const trial = read('fork-a-proc');
  for (const row of trial.events.slice(98, 101)) row.utxoHash = reused;
  verifyPool(trial, false, 'A');
  const repeat = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyPoolTrials(repeat, '-proc'), /independent/);
  assert.throws(() => verifyPoolTrials(read, '-other'), assert.AssertionError);
});
