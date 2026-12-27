import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyController, verifyCurrentController } from '../lab/verify-return-controller.mjs';
import { verifyArchive, verifyRecheck, verifyRecheckTrials } from '../lab/verify-return-recheck.mjs';

function read(name, version = 11) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

// Modify a fresh copy of an accepted report each time. The command at
// resumeIndex must be the second miner recheck in the full native trace.
function trials(check, modes = ['single', 'double', 'control']) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of modes) {
      const original = read(mode + '-' + topology);
      verifyRecheck(original, vm, mode);
      const i = original.events.findLastIndex(row => row.event === 'recheck-relay');
      const first = original.events.findIndex(row => row.event === 'receipt-pending');
      assert.ok(i > first);
      assert.equal(original.controller.restart.resumeIndex, i - first);
      function reject(mutate) {
        const run = structuredClone(original);
        mutate(run.controller, run.events, i);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyRecheck(run, vm, mode), assert.AssertionError, String(mutate));
      }
      check(reject, vm);
    }
  }
}

test('the second controller exits before the reply and leaves the unknown journal intact', () => {
  trials(reject => {
    reject(c => delete c.restart);
    reject(c => c.restart.checkpoint = c.checkpoint);
    reject(c => c.restart.signal = 'SIGTERM');
    reject(c => c.restart.resumeIndex--);
    reject(c => c.restart.resumeIndex++);
    reject(c => c.restart.journalSha256 = '0'.repeat(64));
    reject(c => c.restart.previousReply = 'unexpected');
  });
});

test('recovery queries B again even when the trace and command list are edited together', () => {
  trials(reject => {
    reject(c => c.recoveryCommands[c.restart.resumeIndex] = 'C.retry-without-reply');
    reject((c, rows, i) => {
      c.recoveryCommands.splice(c.restart.resumeIndex, 1);
      rows.splice(i, 1);
    });
    reject((c, rows, i) => {
      c.recoveryCommands.splice(c.restart.resumeIndex, 0, 'B.recheck-relay');
      rows.splice(i, 0, structuredClone(rows[i]));
    });
    reject((c, rows, i) => {
      const send = rows.find(row => row.event === 'retry-without-reply');
      c.recoveryCommands.splice(c.restart.resumeIndex, 0, 'C.retry-without-reply');
      rows.splice(i, 0, { ...send, sendCalls: 2 });
    });
  });
});

test('both miner observations match the same payment, connection and subsequent receipt', () => {
  trials((reject, vm) => {
    for (const relative of [-1, 0]) {
      const wrongEvent = relative === -1 ? 'recheck-relay' : 'recheck-late';
      reject((c, rows, i) => rows[i + relative].event = wrongEvent);
      reject((c, rows, i) => rows[i + relative].id = 'C');
      reject((c, rows, i) => rows[i + relative].retrySuppressed = 1);
      reject((c, rows, i) => rows[i + relative].samePeer = false);
      reject((c, rows, i) => rows[i + relative].txReceivedBytes = 0);
      reject((c, rows, i) => rows[i + relative].signedDigest = '0'.repeat(64));
      if (vm) {
        reject((c, rows, i) => rows[i + relative].boot = rows[1].boot);
        reject((c, rows, i) => rows[i + relative].channels = []);
      }
    }
    reject((c, rows, i) => {
      for (const row of rows.slice(i - 1, i + 2)) row.txid = 'a'.repeat(64);
    });
    reject((c, rows, i) => rows[i + 2].sendCalls++);
    reject(c => c.restart.journalSha256 = c.afterSha256);
  }, ['single', 'double']);
});

test('the empty replacement link stays unresolved after a second interruption', () => {
  trials(reject => {
    reject((c, rows, i) => rows[i - 1].elapsedMs = 14_999);
    reject((c, rows, i) => rows[i].retrySuppressed = true);
    reject((c, rows, i) => rows[i].sequence++);
    reject((c, rows, i) => rows[i].txid = c.before.txid);
    reject((c, rows, i) => rows[i].delivery = 'received');
    reject((c, rows, i) => rows[i + 1].txReceivedBytes = 5428);
    reject(c => c.result = 'received');
  }, ['control']);
});

test('the two controller revisions cannot exchange either host script or their full manifest', () => {
  const previous = read('single-proc', 10);
  const current = read('single-proc');
  const oldPair = previous.controller.source_sha256;
  const newPair = current.controller.source_sha256;
  verifyController(previous, false, 'single');
  verifyRecheck(current, false, 'single');
  assert.throws(() => verifyCurrentController(previous, false, 'single'), assert.AssertionError);
  const scripts = Object.keys(oldPair);
  for (const files of [scripts, ...scripts.map(path => [path])]) {
    const oldRun = structuredClone(previous);
    const newRun = structuredClone(current);
    for (const path of files) {
      oldRun.controller.source_sha256[path] = newPair[path];
      newRun.controller.source_sha256[path] = oldPair[path];
    }
    assert.throws(() => verifyController(oldRun, false, 'single'), assert.AssertionError);
    assert.throws(() => verifyRecheck(newRun, false, 'single'), assert.AssertionError);
  }
});

test('restored rechecks require fresh payment identities across trials and prior archives', () => {
  const ids = verifyRecheckTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const trial = read('double-vm');
  const digest = run => run.events.find(row => row.event === 'recovered').credit.signedDigest;
  const donors = [read('single-proc'), read('double-proc-prior'), read('control-vm', 10), read('single-proc-arrival', 9)];
  for (const donor of donors) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(digest(trial), digest(donor)));
    verifyRecheck(reused, true, 'double');
    const load = name => name === 'double-vm' ? reused : read(name);
    assert.throws(() => verifyRecheckTrials(load), /independent/);
  }
});
