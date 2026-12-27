import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyLate, verifyLateTrials } from '../lab/verify-return-late.mjs';
import { verifyLateRelay } from '../lab/verify-spend.mjs';

function read(name, version = 'v0.12-dev.4') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function row(run, event, id) {
  const matches = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(matches.length, 1, `Expected one ${event} for ${id ?? 'the trial'}`);
  return matches[0];
}

function trials(check) {
  for (const vm of [false, true]) {
    const topology = vm ? 'vm' : 'proc';
    for (const mode of ['single', 'double', 'control']) {
      const original = read(mode + '-' + topology);
      verifyLate(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyLate(run, vm, mode), assert.AssertionError, `${mode} ${topology} ${change}`);
      }
      check({ original, vm, mode, topology, reject });
    }
  }
}

test('the miner must recheck the same link after the full empty observation', () => {
  trials(({ reject, vm, mode }) => {
    const event = mode === 'control' ? 'recheck-relay' : 'recheck-late';
    reject(get => get('observe-relay').elapsedMs = 14_999);
    reject(get => get('observe-relay').automatic = true);
    reject(get => get(event).samePeer = false);
    reject(get => get(event).connections++);
    reject(get => get(event).retrySuppressed = mode === 'control');
    reject(get => get(event).sequence++);
    reject(get => get(event).txReceivedBytes++);
    reject(get => get(event).txid = get('recovered').credit.txid);
    reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
    if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    reject((get, run) => run.events.splice(run.events.indexOf(get(event)), 1));
    reject((get, run) => {
      const a = run.events.indexOf(get(event));
      const b = run.events.indexOf(get(mode === 'control' ? 'retry-return' : 'release-return'));
      [run.events[a], run.events[b]] = [run.events[b], run.events[a]];
    });
  });
});

test('a controlled release and a retry are mutually exclusive even when the payment is identical', () => {
  trials(({ mode, reject }) => {
    const control = mode === 'control';
    const event = control ? 'retry-return' : 'release-return';
    reject(get => get(event)[control ? 'explicitRetry' : 'controlledRelease'] = false);
    reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
    reject(get => get('relay-sent').announcement = control ? 'release' : 'retry');
    for (const count of [0, 2]) reject(get => get('relay-sent').sendCalls = count);
    reject((get, run) => {
      const { controlledRelease, ...payment } = get(event);
      run.events.splice(run.events.indexOf(get('relay-received')), 0,
        { ...payment, event: 'retry-return', explicitRetry: true });
    });
    reject(get => get('relay-received').txReceivedBytes *= 2);
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats -= get('recovered').spend.feeSats);
  });
});

test('passive delivery before or after the observation needs no wallet announcement', () => {
  // In-memory alternatives exercise the general reader. Neither can count as
  // a live controlled release or as a control that actually needed a retry.
  for (const vm of [false, true]) {
    const run = read(vm ? 'double-vm' : 'double-proc');
    run.events.splice(run.events.indexOf(row(run, 'release-return')), 1);
    const check = row(run, 'recheck-late');
    check.event = 'recheck-relay';
    const sent = row(run, 'relay-sent');
    Object.assign(sent, { announcement: 'none', sendCalls: 0 });
    for (const early of [false, true]) {
      if (early) {
        const { txid, signedDigest, sequence, txReceivedBytes } = check;
        Object.assign(row(run, 'observe-relay'), {
          automatic: true, pending: 1, txid, signedDigest, sequence, txReceivedBytes,
        });
        run.events.splice(run.events.indexOf(check), 1);
      }
      verifyLateRelay(run, vm, true);
      for (const mode of ['control', 'double']) {
        assert.throws(() => verifyLate(run, vm, mode), assert.AssertionError);
      }
      sent.sendCalls = 1;
      assert.throws(() => verifyLateRelay(run, vm, true), assert.AssertionError);
      sent.sendCalls = 0;
    }
  }
});

test('all six independent late trials require the complete dev.4 relay implementation', () => {
  trials(({ reject, topology }) => {
    const prior = read('double-' + topology, 'v0.12-dev.3').source_sha256;
    reject((_, run) => run.source_sha256 = prior);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = prior[path]);
    }
  });
  const ids = verifyLateTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const reused = read('double-vm');
  const boot = row(read('control-vm'), 'ready', 'B').boot;
  for (const event of reused.events) if (event.id === 'B') event.boot = boot;
  verifyLate(reused, true, 'double');
  assert.throws(() => verifyLateTrials(name => name === 'double-vm' ? reused : read(name)), assert.AssertionError);
});
