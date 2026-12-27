import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyResume, verifyResumeTrials } from '../lab/verify-return-resume.mjs';

function read(name, version = 25) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.11-dev.${version}/${name}.json`, import.meta.url)));
}

const profiles = ['pending', 'confirmed'];

function trials(check) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of profiles) {
      const name = `${mode}-${topology}`;
      const original = read(name);
      verifyResume(original, vm, mode);

      function reject(change) {
        const run = structuredClone(original);
        const row = (event, id = 'C') => {
          const matches = run.events.filter(e => e.event === event && e.id === id);
          assert.equal(matches.length, 1, `${name} expected one ${id} ${event}`);
          return matches[0];
        };
        // Fixture mistakes and edits that change nothing must fail the test.
        change(row, run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyResume(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }

      check({ original, mode, vm, reject });
    }
  }
}

test('the crash is tied to the exact signed return after rollback', () => {
  trials(({ reject, vm }) => {
    reject(row => row('crash').signal = 'SIGTERM');
    reject(row => row('crash').noDump = false);
    reject(row => delete row('crash').cookieCleared);
    reject(row => row('crash').lastTip = row('first-confirmed').tip);
    reject(row => row('crash').utxoHash = row('credited').utxoHash);
    reject(row => row('crash').txid = row('rolled-back').credit.txid);
    reject(row => row('crash').signedDigest = row('rolled-back').credit.signedDigest);
    reject(row => row('crash').sequence = -1);
    reject(row => row('sender-down', 'B').connections = 2);
    if (vm) {
      reject(row => row('sender-down', 'B').channels = [row('ready').ip]);
      reject(row => row('cold').boot = row('ready', 'A').boot);
    }
  });
});

test('the restarted sender must show an empty pool before it opens the wallet', () => {
  trials(({ reject, vm }) => {
    for (const event of ['cold', 'recovered']) {
      reject(row => row(event).networkactive = true);
      reject(row => row(event).connections = 1);
      reject(row => row(event).forwarded = 1);
      reject(row => row(event).verified = false);
      reject(row => row(event).tip = row('first-confirmed').tip);
      reject(row => row(event).utxoHash = row('first-confirmed').utxoHash);
      if (vm) reject(row => row(event).channels.push(row('ready', 'B').ip));
    }
    reject(row => row('cold').walletCount = 1);
    reject(row => row('cold').pending = 1);
    for (const field of ['noDump', 'inputUnspent', 'outputsAbsent']) {
      reject(row => row('cold')[field] = false);
    }
    reject(row => row('recovered').sequence = row('cold').sequence);
    reject(row => row('recovered').sequence = row('cold').sequence + 2);
  });
});

test('wallet load alone recovers the same return and reserves the original output', () => {
  trials(({ reject }) => {
    reject(row => row('recovered').walletLocked = false);
    reject(row => row('recovered').pending = 0);
    reject(row => row('recovered').txReceivedBytes = 5428);
    reject(row => row('recovered').txSentBytes = 5428);
    reject(row => row('recovered').available = true);
    reject(row => row('recovered').onChain = false);
    reject(row => row('recovered').spend.inputVout = 1);
    reject(row => row('recovered').spend.txid = row('recovered').credit.txid);
    reject(row => row('recovered').spend.signedDigest = row('recovered').credit.signedDigest);
    reject(row => row('recovered').branch.orphan = null);
    reject(row => row('recovered').wallet = row('first-confirmed').wallet);
    reject(row => row('recovered').wallet.spendableSats = 700_000_000);
    reject(row => row('recovered').wallet.pendingSats -= row('recovered').spend.feeSats);
    reject(row => row('recovered').wallet.receive.payments[0].confirmations = 1);
  });
});

test('the position of block 105 determines the rejoin height, pool and block traffic', () => {
  trials(({ original, vm, mode, reject }) => {
    const confirmed = mode === 'confirmed';
    const rejoin = confirmed ? 'rejoin 105' : 'rejoin 104';
    assert.throws(() => verifyResume(original, vm, confirmed ? 'pending' : 'confirmed'), assert.AssertionError);
    assert.throws(() => verifyResume(original, vm, 'unknown'), assert.AssertionError);
    reject(row => row(rejoin).forwarded = 0);
    reject(row => row(rejoin).blockBytes = confirmed ? 0 : 1);
    reject(row => row(rejoin).height = confirmed ? 104 : 105);
    reject(row => row(rejoin).pending = confirmed ? 1 : 0);
    reject(row => row('remine', 'B').connections = confirmed ? 2 : 1);
    if (confirmed) {
      reject(row => row('mined-away', 'A').tip = row('rolled-back').tip);
      reject(row => row('cold').tip = row('mined-away', 'A').tip);
    }
    reject(row => row('reconfirmed').txReceivedBytes = 5428);
    reject(row => row('reconfirmed').wallet.pendingSats = row('recovered').wallet.pendingSats);
    reject(row => row('reconfirmed', 'A').wallet.spendableSats += 250_000_000);
    reject(row => row('reconfirmed', 'B').index.change.blockHash = row('first-confirmed').tip);
  });
});

test('every restart stage must occur once in order, with the full recovery source set', () => {
  const old = read('fork-a-proc', 24).source_sha256;
  trials(({ reject, mode }) => {
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs']) {
      reject((_, run) => run.source_sha256[path] = old[path]);
    }
    for (const path of ['lab/interrupt-recovery.mjs', 'lab/return-gate.mjs', 'lab/return-recovery.mjs']) {
      reject((_, run) => delete run.source_sha256[path]);
    }
    const rejoin = mode === 'confirmed' ? 'rejoin 105' : 'rejoin 104';
    const phases = [['crash'], ['sender-down', 'B'], ['cold'], ['recovered'], [rejoin]];
    if (mode === 'confirmed') phases.push(['mined-away', 'A']);
    for (const phase of phases) {
      reject((row, run) => run.events.splice(run.events.indexOf(row(...phase)), 1));
    }
    reject((row, run) => {
      const a = run.events.indexOf(row(rejoin));
      const b = run.events.indexOf(row('remine', 'B'));
      [run.events[a], run.events[b]] = [run.events[b], run.events[a]];
    });
    reject((row, run) => run.events.splice(run.events.indexOf(row('cold')), 0, row('cold')));
  });
});

test('the archive requires current unbroken controls and independent recovery trials', () => {
  const names = new Set();
  const ids = verifyResumeTrials(name => {
    assert.ok(!names.has(name));
    names.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(names.size, 22);
  for (const topology of ['proc', 'vm']) {
    for (const profile of ['fork-a', ...profiles]) assert.ok(names.has(`${profile}-${topology}-restored`));
  }
  assert.deepEqual(ids, verifyArchive());
  const replace = (name, report) => verifyResumeTrials(key => key === name ? report : read(key));
  assert.throws(() => replace('fork-a-proc', read('fork-a-proc', 24)), assert.AssertionError);
  assert.throws(() => replace('pending-proc', read('fork-a-proc')), assert.AssertionError);
  const copy = read('confirmed-vm');
  const reused = read('pending-vm').events.find(e => e.id === 'C').boot;
  for (const event of copy.events) if (event.id === 'C') event.boot = reused;
  verifyResume(copy, true, 'confirmed');
  assert.throws(() => replace('confirmed-vm', copy), assert.AssertionError);
});
