import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { verifyCurrentRecheck, verifyRecheck } from '../lab/verify-return-recheck.mjs';
import { verifyArchive, verifySettled, verifySettledTrials } from '../lab/verify-return-settled.mjs';

function read(name, version = 12) {
  const directory = new URL(`../evidence/v0.12-dev.${version}/`, import.meta.url);
  return JSON.parse(readFileSync(new URL(name + '.json', directory)));
}

function trials(check, modes = ['single', 'double', 'control']) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of modes) {
      const original = read(mode + '-' + topology);
      verifySettled(original, vm, mode);
      const i = original.controller.resume.eventIndex;
      function reject(mutate) {
        const run = structuredClone(original);
        mutate(run.controller, run.events[i], run.events[i + 1], run.events);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifySettled(run, vm, mode), assert.AssertionError, String(mutate));
      }
      check(reject, vm, mode);
    }
  }
}

test('both interruptions preserve the unknown journal until the new reads', () => {
  trials((reject, vm, mode) => {
    reject(c => c.signal = 'SIGTERM');
    reject(c => c.restart.checkpoint = c.checkpoint);
    reject(c => c.restart.resumeIndex--);
    reject(c => c.restart.journalSha256 = '0'.repeat(64));
    reject(c => c.resume.journalSha256 = '0'.repeat(64));
    reject(c => c.resume.eventIndex--);
    reject(c => c.resume.eventIndex++);
    reject(c => c.before.state = 'confirmed');
    reject(c => c.recoveryExit = 1);
    const previous = read(mode + (vm ? '-vm' : '-proc'), 11);
    for (const [path, hash] of Object.entries(previous.controller.source_sha256)) {
      reject(c => c.source_sha256[path] = hash);
    }
  });
});

test('fresh miner and sender reads cannot be skipped, replayed or replaced with a send', () => {
  trials(reject => {
    reject(c => c.recoveryCommands.pop());
    reject(c => c.recoveryCommands[c.restart.resumeIndex] = 'B.recheck-relay');
    reject((c, miner, sender, rows) => {
      rows.splice(c.resume.eventIndex, 1);
      c.recoveryCommands.splice(c.restart.resumeIndex, 1);
    });
    reject((c, miner, sender, rows) => {
      const dispatched = rows.find(row => row.event === 'retry-without-reply');
      rows.splice(c.resume.eventIndex, 0, { ...dispatched, sendCalls: 2 });
      c.recoveryCommands.splice(c.restart.resumeIndex, 0, 'C.retry-without-reply');
    });
  });
});

test('a lost pool observation cannot stand in for the later active confirmation', () => {
  trials((reject, vm) => {
    const lost = rows => rows.find(row => row.event === 'recheck-late');
    reject((c, b, s, rows) => lost(rows).signedDigest = b.credit.signedDigest);
    reject((c, b, s, rows) => lost(rows).samePeer = false);
    reject((c, b, s, rows) => lost(rows).retrySuppressed = false);
    if (vm) reject((c, b, s, rows) => lost(rows).boot = s.boot);
    reject((c, b, s, rows) => c.resume.eventIndex = rows.findIndex(row => row.event === 'remine'));
    reject(c => c.result = 'received');
    reject(c => c.afterSha256 = journalHash({ ...c.before, state: 'confirmed' }));
    reject((c, b) => c.afterSha256 = journalHash({
      ...c.before, state: 'confirmed', blockHash: b.branch.orphan, height: 103,
    }));
  }, ['single', 'double']);
});

test('the active block, signed transaction and ledger must agree at B and C', () => {
  trials((reject, vm, mode) => {
    reject((c, b) => b.index.returned.blockHash = b.branch.orphan);
    reject((c, b) => b.index.returned.confirmations = 0);
    reject((c, b) => b.spend.signedDigest = b.credit.signedDigest);
    reject((c, b, s) => s.spend.txid = s.credit.txid);
    reject((c, b, s) => s.tip = b.branch.orphan);
    reject((c, b, s) => s.utxoHash = b.tip);
    reject((c, b, s) => s.wallet.pendingSats++);
    if (mode === 'double') reject((c, b, s) => s.accounting.sends++);
  }, ['single', 'double']);
});

test('an empty replacement pool cannot confirm a transaction or change the intent', () => {
  trials(reject => {
    reject((c, b) => {
      c.result = 'confirmed';
      c.afterSha256 = journalHash({ ...c.before, state: c.result, blockHash: b.tip, height: b.height });
    });
    reject(c => c.afterSha256 = '0'.repeat(64));
    reject((c, b) => b.txReceivedBytes = 5428);
    reject((c, b, s) => s.sendCalls++);
  }, ['control']);
});

test('rechecking a receipt and checking for a mined return cannot exchange records or revisions', () => {
  for (const mode of ['single', 'double', 'control']) {
    const current = read(mode + '-proc-prior');
    verifyCurrentRecheck(current, false, mode);
    assert.throws(() => verifyRecheck(current, false, mode), assert.AssertionError);
    assert.throws(() => verifyCurrentRecheck(read(mode + '-proc', 11), false, mode), assert.AssertionError);
    assert.throws(() => verifySettled(current, false, mode), assert.AssertionError);
    assert.throws(() => verifyCurrentRecheck(read(mode + '-proc'), false, mode), assert.AssertionError);
  }
});

test('settlement trials are independent of each other and prior recovery paths', () => {
  const ids = verifySettledTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const trial = read('double-vm');
  const identity = run => run.events.find(row => row.event === 'recovered').credit.signedDigest;
  for (const donor of [read('single-proc'), read('single-proc-prior'), read('double-vm', 11), read('control-proc-prior', 11)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(identity(trial), identity(donor)));
    verifySettled(reused, true, 'double');
    assert.throws(() => verifySettledTrials(name => name === 'double-vm' ? reused : read(name)), /independent/);
  }
});
