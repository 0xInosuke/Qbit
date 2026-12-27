import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertFreshReconnectIds, verifyArchive, verifyCurrentReconnect, verifyReconnect, verifyReconnectTrials,
} from '../lab/verify-return-reconnect.mjs';
import { verifyReply } from '../lab/verify-return-reply.mjs';
import { verifyRetainedSpend } from '../lab/verify-spend.mjs';

function read(name, version = 'v0.12-dev.6') {
  const path = new URL(`../evidence/${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function row(run, event, id) {
  const matches = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(matches.length, 1, event);
  return matches[0];
}

function trials(check, modes = ['single', 'double']) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of modes) {
      const name = mode + '-' + topology;
      const original = read(name);
      verifyReconnect(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyReconnect(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }
      check({ original, vm, mode, name, reject });
    }
  }
}

test('the drop-capable gate still handles a retained receipt and a same-link control', () => {
  const ids = [];
  for (const mode of ['single', 'control']) {
    const run = read(mode + '-proc-retained', 'v0.12-dev.7');
    ids.push(...verifyRetainedSpend(run, mode));
    assert.throws(() => verifyCurrentReconnect(run, false, mode), assert.AssertionError);
    assert.throws(() => verifyRetainedSpend(run, mode === 'single' ? 'control' : 'single'), assert.AssertionError);
    assert.throws(() => verifyReconnect(run, false, mode), assert.AssertionError);
    assert.equal(row(run, 'relay-sent').sendCalls, 1);
  }
  assertFreshReconnectIds(ids);
});

test('the old connection records the transfer but cannot establish receipt', () => {
  trials(({ reject }) => {
    reject(get => get('retry-without-reply').replyWithheld = false);
    reject(get => get('receipt-interrupted').samePeer = false);
    reject(get => get('receipt-interrupted').txReceivedBytes = 0);
    reject(get => get('receipt-interrupted').txid = get('relay-sent').txid);
    reject(get => get('relay-sent').txSentBytes *= 2);
    reject(get => get('relay-sent').replyWithheld = false);
    for (const event of ['receipt-interrupted', 'return-disconnected', 'miner-unlinked', 'return-reconnected']) {
      reject(get => get(event).delivery = 'received');
      reject(get => get(event).pending = 0);
      reject((get, { events }) => events.splice(events.indexOf(get(event)), 1));
    }
  });
});

test('both endpoints lose the old link before the replacement connects', () => {
  trials(({ reject, vm }) => {
    for (const event of ['return-disconnected', 'miner-unlinked']) {
      reject(get => get(event).networkactive = !get(event).networkactive);
      reject(get => get(event).connections++);
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
    for (const event of ['return-reconnected', 'receipt-recovered']) {
      reject(get => get(event).peerChanged = false);
      reject(get => get(event).connections = 2);
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
    reject((get, { events }) => {
      const i = events.indexOf(get('miner-unlinked'));
      [events[i], events[i + 1]] = [events[i + 1], events[i]];
    });
  });
});

test('the fresh receipt requires the original signed payment in the retained pool', () => {
  trials(({ reject }) => {
    for (const event of ['return-reconnected', 'receipt-recovered']) {
      reject(get => get(event).txid = get('recovered').credit.txid);
      reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
      reject(get => get(event).sequence++);
      reject(get => get(event).txReceivedBytes = 5428);
      reject(get => get(event).txSentBytes = 5428);
    }
    reject(get => get('receipt-recovered').delivery = 'unknown');
    reject((get, { events }) => events.splice(events.indexOf(get('receipt-recovered')), 1));
    reject((get, { events }) => {
      const [payer] = events.splice(events.indexOf(get('restore-payer')), 1);
      events.splice(events.indexOf(get('receipt-recovered')), 0, payer);
    });
  });
});

test('a reconnection cannot add a relay request, fee, confirmation or network copy', () => {
  trials(({ mode, reject }) => {
    for (const event of ['relay-sent', 'return-disconnected', 'return-reconnected']) {
      reject(get => get(event).sendCalls++);
    }
    reject((get, { events }) => events.splice(events.indexOf(get('receipt-recovered')), 0, get('relay-sent')));
    reject(get => get('reconfirmed', 'B').txReceivedBytes = 5428);
    reject(get => get('reconfirmed', 'C').txSentBytes = 5428);
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats -= get('recovered').spend.feeSats);
    if (mode === 'double') reject(get => get('reconfirmed', 'C').accounting.sends++);
  });
});

test('the same-link control and historical source sets cannot substitute for a reconnect', () => {
  trials(({ name, vm, mode, original, reject }) => {
    for (const other of ['single', 'double', 'control', 'unknown']) {
      if (other !== mode) assert.throws(() => verifyReconnect(original, vm, other), assert.AssertionError);
    }
    if (mode === 'control') {
      reject(get => get('relay-received').txReceivedBytes = 0);
      reject(get => get('relay-sent').sendCalls++);
    }
    const gate = 'lab/return-gate.mjs';
    reject((_, run) => run.source_sha256[gate] = read(name, 'v0.12-dev.4').source_sha256[gate]);
    const old = read(name, 'v0.12-dev.5');
    verifyReply(old, vm, mode);
    assert.throws(() => verifyReconnect(old, vm, mode), assert.AssertionError);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = old.source_sha256[path]);
    }
  }, ['single', 'double', 'control']);
});

test('all reconnect trials must be independent of each other and prior archives', () => {
  const ids = verifyReconnectTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  for (const version of ['v0.12-dev.6', 'v0.12-dev.5', 'v0.12-dev.4']) {
    const reused = read('double-vm');
    const boot = row(read('control-vm', version), 'ready', 'B').boot;
    for (const event of reused.events) if (event.id === 'B') event.boot = boot;
    verifyReconnect(reused, true, 'double');
    const load = name => name === 'double-vm' ? reused : read(name);
    assert.throws(() => verifyReconnectTrials(load), assert.AssertionError);
  }
});
