import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { journalHash } from '../lab/verify-return-controller.mjs';
import { archivedSettleIds, verifySettle, verifySettleTrials } from '../lab/verify-return-settle.mjs';
import { verifyArchive, verifyResume, verifyResumeTrials } from '../lab/verify-return-settle-resume.mjs';

function read(name, version = 28) {
  const file = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file));
}

function cases(check) {
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      const original = read(name);
      function reject(mutate) {
        const trial = structuredClone(original);
        const { controller, events } = trial;
        const { source_sha256: sources, steps, supervisor: { starts }, settlement, resume } = controller;
        mutate({ events, steps, starts, settlement, resume, controller, sources });
        assert.notDeepEqual(trial, original);
        assert.throws(() => verifyResume(trial, vm, fork), assert.AssertionError, String(mutate));
      }
      check(reject, { vm, fork, name, original });
    }
  }
}

test('the publisher at 109 must die under lock after rename and before directory sync', () => {
  cases(reject => {
    reject(({ resume }) => resume.checkpoint = 'after-directory-sync-before-reply');
    reject(({ resume }) => resume.stop = 'SIGTERM');
    reject(({ resume }) => resume.signal = 'SIGSTOP');
    reject(({ resume }) => resume.lockHeld = false);
    reject(({ starts }) => starts[6].exit = 0);
    reject(({ steps }) => steps[8].exit = 0);
    reject(({ starts, steps }) => starts[6].exit = steps[8].exit = 77);
    reject(({ settlement }) => settlement.acknowledged = true);
    reject(({ settlement }) => settlement.directorySynced = true);
    reject(({ settlement }) => settlement.sameFile = true);
    reject(({ settlement }) => settlement.outcome = 'reused');
    reject(({ steps }) => steps[8].afterSha256 = steps[8].beforeSha256);
  });
});

test('recovery must query the same miner and locked wallet over new requests', () => {
  cases((reject, { vm }) => {
    reject(({ starts }) => starts.pop());
    reject(({ starts }) => starts[7].mode = 'settle');
    reject(({ steps }) => steps[9].reads.reverse());
    reject(({ starts, steps }) => starts[7].reads = steps[9].reads = [73, 74]);
    reject(({ events }) => events.splice(75, 2));
    reject(({ events }) => events.splice(75, 2, events[76], events[75]));
    reject(({ events }) => events[75] = events[67]);
    reject(({ events }) => events[76].walletLocked = false);
    reject(({ events }) => events[75].walletCount++);
    reject(({ events }) => events[76].id = events[76].id === 'A' ? 'C' : 'A');
    if (vm) {
      reject(({ events }) => events[75].boot = events[76].boot);
      reject(({ events }) => events[76].channels.pop());
    } else {
      reject(({ events }) => events[75].channels = []);
    }
  });
});

test('a second pair of matching replies cannot change the signed payment, fee or chain', () => {
  cases(reject => {
    for (const [key, value] of [
      ['height', 107], ['tipTransactions', 3], ['confirmations', true], ['verified', false],
      ['pending', 1], ['feeSats', 5_820], ['signedDigest', '1'.repeat(64)], ['txid', '2'.repeat(64)],
    ]) {
      reject(({ events }) => events[75][key] = events[76][key] = value);
    }
    reject(({ events }) => events[75].previous = events[76].previous = events[52].tip);
    reject(({ events }) => events[75].utxoHash = events[76].utxoHash = events[67].utxoHash);
    reject(({ events }) => events[75].inclusion.active = events[76].inclusion.active = true);
    reject(({ events }) => events.slice(70, 77).forEach(row => row.feeSats++));
    reject(({ events }) => events[76].walletConfirmations = 0);
    reject(({ events }) => events[76].spendableSats -= 2_910);
    reject(({ events }) => events[76].pendingSats = 250_000_000);
  });
});

test('only recovery may acknowledge the unchanged and synchronized journal at 109', () => {
  cases(reject => {
    reject(({ resume }) => resume.acknowledged = false);
    reject(({ resume }) => resume.sameFile = false);
    reject(({ resume }) => resume.directorySynced = false);
    reject(({ resume }) => resume.outcome = 'replaced');
    reject(({ resume }) => resume.height = 108);
    reject(({ resume }) => resume.sendCalls = 1);
    reject(({ steps }) => steps[9].state = 'unknown');
    reject(({ starts, steps }) => starts[7].exit = steps[9].exit = -9);
    reject(({ steps }) => steps[9].beforeSha256 = steps[8].beforeSha256);
    reject(({ starts }) => starts[7].journalSha256 = starts[6].journalSha256);
    reject(({ resume, steps }) => resume.journalSha256 = steps[9].afterSha256 = steps[8].beforeSha256);
    // Consistent internal hashes are insufficient if the receipt names the parent block.
    reject(({ events, starts, steps, settlement, resume }) => {
      const { txid, signedDigest, previous } = events[75];
      const digest = journalHash({ version: 1, state: 'confirmed', txid, signedDigest, height: 109, blockHash: previous });
      starts[7].journalSha256 = settlement.journalSha256 = resume.journalSha256 = digest;
      steps[8].afterSha256 = steps[9].beforeSha256 = steps[9].afterSha256 = digest;
    });
  });
});

test('resume verification retains the real shutdown and all prior journal transitions', () => {
  cases((reject, { vm, fork, original }) => {
    const copy = structuredClone(original);
    verifyResume(original, vm, fork);
    assert.deepEqual(original, copy);
    assert.throws(() => verifySettle(original, vm, fork), assert.AssertionError);
    reject(({ controller }) => controller.lostReply.recovery.acknowledged = true);
    reject(({ events }) => events[69].id = 'C');
    reject(({ events }) => events[77].height = 108);
    reject(({ events }) => events[78].daemonStopped = false);
    reject(({ events }) => events[79].pending = 1);
    reject(({ events }) => events[79].tip = events[67].tip);
    reject(({ events }) => events.splice(77, 0, events[16]));
  });
});

test('the original settlement scripts stay paired and cannot attest to the new interruption', () => {
  cases((reject, { vm, fork, name, original }) => {
    const prior = read(name, 27);
    verifySettle(prior, vm, fork);
    assert.throws(() => verifyResume(prior, vm, fork), assert.AssertionError);
    for (const path of ['lab/resume_trial.py', 'lab/payment_resume.py']) {
      reject(({ sources }) => delete sources[path]);
    }
    const pair = ['lab/settle_trial.py', 'lab/payment_settle.py'];
    for (const path of pair) {
      const mixed = structuredClone(prior);
      mixed.controller.source_sha256[path] = original.controller.source_sha256[path];
      assert.throws(() => verifySettle(mixed, vm, fork), assert.AssertionError);
      reject(({ sources }) => sources[path] = prior.controller.source_sha256[path]);
    }
    reject(({ sources }) => pair.forEach(path => sources[path] = prior.controller.source_sha256[path]));
  });
  const mixed = name => name === 'fork-a-proc' ? read(name, 27) : read('control-c-proc');
  assert.throws(() => verifySettleTrials(mixed, '-proc'), /Mixed settlement script revisions/);
});

test('recovered trials and uninterrupted controls must be independent of historical controls', () => {
  const ids = verifyArchive();
  assert.equal(ids.length, new Set(ids).size);
  assert.throws(() => verifyResumeTrials(read, '-other'), assert.AssertionError);
  const historical = new Set(archivedSettleIds());
  for (const name of ['fork-a-vm', 'control-c-proc', 'control-a-vm', 'active-c-proc']) {
    assert.ok(historical.has(read(name, 27).events.at(-1).tip));
  }
  const trial = read('fork-a-proc');
  const earlier = read('control-c-vm', 27).events[60].utxoHash;
  for (const row of trial.events.slice(70, 77)) row.utxoHash = earlier;
  verifyResume(trial, false, 'A');
  const repeated = name => name === 'fork-a-proc' ? trial : read(name);
  assert.throws(() => verifyResumeTrials(repeated, '-proc'), /independent/);
});
