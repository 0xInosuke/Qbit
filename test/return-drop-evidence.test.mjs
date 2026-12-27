import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyCurrentDrop, verifyDrop, verifyDropTrials } from '../lab/verify-return-drop.mjs';
import { verifyArchive as verifyArrivals } from '../lab/verify-return-arrival.mjs';
import { verifyArchivedArrivalSpend } from '../lab/verify-spend.mjs';
import { verifyCurrentReconnect, verifyReconnect } from '../lab/verify-return-reconnect.mjs';
import { verifyCurrentReply } from '../lab/verify-return-reply.mjs';

const explicit = ['single', 'double'];
const modes = [...explicit, 'control'];

function read(name, version = 'v0.12-dev.7') {
  const path = new URL(`../evidence/${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function currentSources(run) {
  const paths = [...Object.keys(run.source_sha256), 'lab/startup-report.mjs'];
  return Object.fromEntries(paths.map(path => {
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    return [path, createHash('sha256').update(bytes).digest('hex')];
  }));
}

function row(run, event, id) {
  const matches = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(matches.length, 1, event);
  return matches[0];
}

function trials(check, scenarios = modes) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of scenarios) {
      const name = mode + '-' + topology;
      const original = read(name);
      verifyDrop(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyDrop(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }
      check({ name, vm, mode, original, reject });
    }
  }
}

test('the dev.8 no-fallback run stops at 104 without reusing a late-arrival trial', () => {
  const run = read('hold-proc', 'v0.12-dev.8');
  const ids = [...verifyArrivals(), ...verifyArchivedArrivalSpend(run, false, true, 'hold')];
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(row(run, 'hold-return').sendCalls, 1);
  assert.equal(row(run, 'hold-return').delivery, 'unknown');
  assert.deepEqual(run.events.filter(e => e.event === 'halt').map(e => [e.id, e.height, e.pending]),
    [['C', 104, 1], ['A', 104, 1], ['B', 104, 0]]);
  assert.throws(() => verifyArchivedArrivalSpend(run, false, true, 'reannounce'), assert.AssertionError);
  assert.throws(() => verifyCurrentDrop(run, false, 'control'), assert.AssertionError);
});

test('an early disconnect discards the paused stream before the miner receives any payment bytes', () => {
  trials(({ reject, vm }) => {
    reject(get => get('retry-without-reply').outboundPaused = false);
    reject(get => get('retry-without-reply').replyWithheld = false);
    reject(get => get('receipt-pending').txReceivedBytes = 5428);
    reject(get => get('drop-return').discarded = false);
    reject(get => get('drop-return').outboundPaused = true);
    reject(get => get('drop-return').txSentBytes = 5428);
    reject(get => get('drop-return').event = 'resume-return');
    reject(get => get('miner-unlinked').pending = 1);
    for (const event of ['drop-return', 'miner-unlinked']) {
      reject(get => get(event).networkactive = !get(event).networkactive);
      reject(get => get(event).connections++);
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
  });
});

test('the empty miner must observe and recheck the new peer across two nonoverlapping windows', () => {
  trials(({ reject, vm }) => {
    for (const event of ['observe-relay', 'observe-replacement']) {
      reject(get => get(event).elapsedMs = 14999);
      reject(get => get(event).elapsedMs += 0.5);
      reject(get => get(event).windowMs++);
    }
    reject((get, run) => {
      const duration = Date.parse(run.completed_utc) - Date.parse(run.started_utc);
      get('observe-replacement').elapsedMs = duration - get('observe-relay').elapsedMs + 1;
    });
    reject(get => get('return-reconnected').peerChanged = false);
    reject(get => get('observe-replacement').peerChanged = false);
    reject(get => get('observe-replacement').automatic = true);
    reject(get => get('recheck-replacement').samePeer = false);
    reject(get => get('recheck-replacement').retrySuppressed = true);
    for (const event of ['observe-replacement', 'recheck-replacement']) {
      reject(get => get(event).sequence++);
      reject(get => get(event).pending++);
      reject(get => get(event).txReceivedBytes = 5428);
      reject(get => get(event).signedDigest = get('recovered').spend.signedDigest);
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
  });
});

test('reconnection and local acceptance leave delivery unknown until independent miner receipt', () => {
  trials(({ reject }) => {
    for (const event of ['retry-without-reply', 'receipt-pending', 'drop-return', 'miner-unlinked',
      'return-reconnected', 'observe-replacement', 'recheck-replacement']) {
      reject(get => get(event).delivery = 'received');
      reject((get, { events }) => events.splice(events.indexOf(get(event)), 1));
    }
    for (const event of ['retry-without-reply', 'drop-return', 'return-reconnected']) {
      reject(get => get(event).sendCalls++);
    }
    reject((get, { events }) => {
      const i = events.indexOf(get('observe-replacement'));
      [events[i], events[i + 1]] = [events[i + 1], events[i]];
    });
  });
});

test('the no-reannouncement control ends with A isolated, B empty and the return pending at 104', () => {
  trials(({ reject }) => {
    reject(get => get('hold-return').delivery = 'failed');
    reject(get => get('hold-return').sendCalls++);
    reject(get => get('hold-return').samePeer = false);
    reject(get => get('hold-return').txSentBytes = 5428);
    reject(get => get('hold-return').signedDigest = get('recovered').credit.signedDigest);
    reject(get => get('halt', 'A').networkactive = true);
    reject(get => get('halt', 'A').connections = 1);
    reject(get => get('halt', 'C').pending = 0);
    reject(get => get('halt', 'B').pending = 1);
    reject(get => get('halt', 'B').height = 105);
    reject((get, { events }) => events.splice(events.indexOf(get('halt', 'C')), 0, get('hold-return')));
  }, ['control']);
});

test('one explicit reannouncement must carry the identical return to B exactly once before remine', () => {
  trials(({ reject, mode }) => {
    reject(get => get('reannounce-return').delivery = 'received');
    reject(get => get('reannounce-return').explicitRetry = false);
    reject(get => get('reannounce-return').previewOnly = false);
    reject(get => get('relay-received').delivery = 'unknown');
    reject(get => get('relay-received').txReceivedBytes *= 2);
    reject(get => get('relay-sent').txSentBytes = 0);
    for (const event of ['reannounce-return', 'relay-sent']) {
      for (const count of [1, 3]) reject(get => get(event).sendCalls = count);
    }
    for (const event of ['reannounce-return', 'relay-received', 'relay-sent']) {
      reject(get => get(event).samePeer = false);
      reject(get => get(event).txid = get('recovered').credit.txid);
      reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
    }
    reject((get, { events }) => {
      const [payer] = events.splice(events.indexOf(get('restore-payer')), 1);
      events.splice(events.indexOf(get('relay-received')), 0, payer);
    });
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').spend.feeSats++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats--);
    if (mode === 'double') reject(get => get('reconfirmed', 'C').accounting.sends++);
  }, explicit);
});

test('pre-delivery trials reject historical modules, late disconnects and swapped controls', () => {
  trials(({ original, vm, mode, reject, name }) => {
    const old = read(name, 'v0.12-dev.6');
    verifyReconnect(old, vm, mode);
    assert.throws(() => verifyCurrentReconnect(old, vm, mode), assert.AssertionError);
    // In memory, check the legacy event schema under today's source set.
    // The archived verifier must still require the exact dev.6 files.
    const fixture = { ...old, source_sha256: currentSources(original) };
    verifyCurrentReconnect(fixture, vm, mode);
    if (mode === 'control') verifyCurrentReply(fixture, vm, 'double');
    assert.throws(() => verifyReconnect(fixture, vm, mode), assert.AssertionError);
    assert.throws(() => verifyDrop(fixture, vm, mode), assert.AssertionError);
    assert.throws(() => verifyDrop(old, vm, mode), assert.AssertionError);
    assert.throws(() => verifyCurrentReconnect(original, vm, mode), assert.AssertionError);
    assert.throws(() => verifyDrop(original, !vm, mode), assert.AssertionError);
    for (const other of [...modes, 'unknown']) {
      if (other !== mode) assert.throws(() => verifyDrop(original, vm, other), assert.AssertionError);
    }
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-gate.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = old.source_sha256[path]);
    }
  });
});

test('both topologies need fresh trials independent of the earlier reconnect archive', () => {
  const ids = verifyDropTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  for (const donor of [read('control-vm'), read('control-vm', 'v0.12-dev.6')]) {
    const reused = read('double-vm');
    const boot = row(donor, 'ready', 'B').boot;
    for (const event of reused.events) if (event.id === 'B') event.boot = boot;
    verifyDrop(reused, true, 'double');
    const load = name => name === 'double-vm' ? reused : read(name);
    assert.throws(() => verifyDropTrials(load), assert.AssertionError);
  }
});
