import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assertFreshArrivalIds, verifyArrival, verifyCurrentArrival, verifyCurrentArrivalTrials,
} from '../lab/verify-return-arrival.mjs';
import { verifyArchive, verifyRace, verifyRaceTrials } from '../lab/verify-return-race.mjs';

const races = ['single', 'double'];
const modes = [...races, 'control'];

function read(name, version = 'v0.12-dev.9') {
  const path = new URL(`../evidence/${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path));
}

function row(run, event, id) {
  const matches = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(matches.length, 1, event);
  return matches[0];
}

// Mutate independent copies. Each original must first pass the same reader.
function trials(check, scenarios = races) {
  for (const topology of ['proc', 'vm']) {
    for (const mode of scenarios) {
      const name = mode + '-' + topology;
      const vm = topology === 'vm';
      const original = read(name);
      verifyRace(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyRace(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }
      check({ name, vm, mode, original, reject });
    }
  }
}

test('the first dispatch waits for two full observations and an empty final miner check', () => {
  trials(({ reject }) => {
    for (const event of ['observe-relay', 'observe-replacement']) {
      reject(get => get(event).elapsedMs = 14_999);
      reject(get => get(event).automatic = true);
    }
    reject((get, run) => {
      const total = Date.parse(run.completed_utc) - Date.parse(run.started_utc);
      get('observe-replacement').elapsedMs = total - get('observe-relay').elapsedMs + 1;
    });
    reject(get => get('defer-return').dispatchDeferred = false);
    reject(get => get('drop-return').discarded = false);
    reject(get => get('return-reconnected').peerChanged = false);
    for (const event of ['defer-return', 'drop-return', 'return-reconnected']) {
      reject(get => get(event).sendCalls++);
    }
    const recheck = 'recheck-replacement';
    reject(get => get(recheck).retrySuppressed = true);
    reject(get => get(recheck).sequence++);
    reject(get => get(recheck).pending++);
    reject(get => get(recheck).txReceivedBytes = 5428);
    reject(get => get(recheck).txid = get('guard-return').txid);
    reject(get => get(recheck).delivery = 'received');
    reject(get => get(recheck).samePeer = false);
    reject((get, { events }) => {
      const i = events.indexOf(get(recheck));
      [events[i], events[i + 1]] = [events[i + 1], events[i]];
    });
  });
});

test('a single locked-wallet dispatch and outbound message suppress the fallback without claiming receipt', () => {
  trials(({ reject }) => {
    reject(get => get('release-racing').replyWithheld = false);
    reject(get => get('release-racing').event = 'release-deferred');
    for (const event of ['release-racing', 'guard-return']) {
      reject(get => get(event).delivery = 'received');
      reject(get => get(event).walletLocked = false);
      reject(get => get(event).previewOnly = false);
      reject(get => get(event).explicitRetry = false);
      reject(get => get(event).sendCalls--);
      reject(get => get(event).sendCalls++);
    }
    reject(get => get('guard-return').retrySuppressed = false);
    reject(get => get('guard-return').sequence++);
    reject(get => get('guard-return').txReceivedBytes = 5428);
    reject(get => get('guard-return').txSentBytes = 0);
    reject(get => get('guard-return').txSentBytes *= 2);
    reject(get => get('guard-return').event = 'reannounce-return');
    reject((get, { events }) => events.splice(events.indexOf(get('relay-received')), 0,
      { ...get('release-racing'), event: 'reannounce-return', sendCalls: 2 }));
  });
});

test('B independently matches the same signed bytes before A rejoins and B can mine', () => {
  trials(({ reject, vm }) => {
    for (const event of ['release-racing', 'guard-return', 'relay-received', 'relay-sent']) {
      reject(get => get(event).samePeer = false);
      reject(get => get(event).txid = get('recovered').credit.txid);
      reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
      reject((get, { events }) => events.splice(events.indexOf(get(event)), 1));
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
    reject(get => get('relay-received').id = 'C');
    reject(get => get('relay-received').delivery = 'unknown');
    reject(get => get('relay-received').txReceivedBytes = 0);
    reject(get => get('relay-received').txReceivedBytes *= 2);
    reject(get => get('relay-received').sequence++);
    reject(get => get('relay-sent').sendCalls++);
    reject(get => get('relay-sent').txSentBytes = 0);
    reject((get, { events }) => {
      const [payer] = events.splice(events.indexOf(get('restore-payer')), 1);
      events.splice(events.indexOf(get('relay-received')), 0, payer);
    });
  });
});

test('the empty control needs two submissions, a single transfer and no guard cancellation', () => {
  trials(({ original, vm, reject }) => {
    verifyCurrentArrival(original, vm, 'control');
    reject(get => get('retry-without-reply').replyWithheld = false);
    reject(get => get('recheck-replacement').pending++);
    reject(get => get('reannounce-return').event = 'guard-return');
    reject(get => get('reannounce-return').retrySuppressed = true);
    reject(get => get('reannounce-return').sendCalls--);
    reject(get => get('relay-sent').sendCalls--);
    reject(get => get('relay-sent').txSentBytes *= 2);
  }, ['control']);
});

test('both recovery paths settle the original fee, change and one active confirmation', () => {
  trials(({ reject, mode }) => {
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'B').utxoHash = get('recovered').utxoHash);
    reject(get => get('reconfirmed', 'A').wallet.spendableSats++);
    reject(get => get('reconfirmed', 'C').spend.feeSats++);
    reject(get => get('reconfirmed', 'C').spend.changeSats--);
    if (mode !== 'single') reject(get => get('reconfirmed', 'C').accounting.sends++);
  }, modes);
});

test('before-check and after-check trials cannot exchange source pins or delayed traces', () => {
  trials(({ name, original, vm, mode, reject }) => {
    const old = read(name, 'v0.12-dev.8');
    verifyArrival(old, vm, mode);
    assert.throws(() => verifyArrival(original, vm, mode), assert.AssertionError);
    assert.throws(() => verifyRace(old, vm, mode), assert.AssertionError);
    assert.throws(() => verifyRace(original, !vm, mode), assert.AssertionError);
    for (const other of [...modes, 'unknown']) {
      if (other !== mode) assert.throws(() => verifyRace(original, vm, other), assert.AssertionError);
    }
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = old.source_sha256[path]);
    }
    reject((_, run) => delete run.source_sha256['lab/startup-report.mjs']);
    reject((_, run) => run.source_sha256['lab/startup-report.mjs'] = '0'.repeat(64));
    // Supply the old event sequence as an in-memory input to today's
    // reader. Only the ordinary two-call control has the same event order.
    const fixture = { ...old, source_sha256: original.source_sha256 };
    verifyCurrentArrival(fixture, vm, mode);
    if (mode !== 'control') {
      assert.throws(() => verifyRace(fixture, vm, mode), assert.AssertionError);
      assert.throws(() => verifyCurrentArrival(original, vm, mode), assert.AssertionError);
    }
  }, modes);
});

test('a separate process run still cancels on the miner receipt before the sender guard', () => {
  const run = read('single-proc-arrival');
  const ids = verifyCurrentArrival(run, false, 'single');
  assertFreshArrivalIds([...verifyArchive(), ...ids]);
  assert.equal(row(run, 'recheck-arrival').retrySuppressed, true);
  assert.equal(row(run, 'relay-sent').sendCalls, 1);
  assert.throws(() => verifyArrival(run, false, 'single'), assert.AssertionError);
  assert.throws(() => verifyRace(run, false, 'single'), assert.AssertionError);
});

test('replacement races use independent identities, including the previous no-fallback control', () => {
  const ids = verifyRaceTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const previous = name => ({ ...read(name, 'v0.12-dev.8'), source_sha256: read(name).source_sha256 });
  assert.throws(() => verifyCurrentArrivalTrials(previous), /independent/);
  const trial = read('double-vm');
  for (const donor of [read('single-vm'), read('control-vm', 'v0.12-dev.8'), read('hold-proc', 'v0.12-dev.8')]) {
    const identity = donor.all_guests_powered_off
      ? run => row(run, 'ready', 'B').boot
      : run => row(run, 'recovered').spend.signedDigest;
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(identity(trial), identity(donor)));
    verifyRace(reused, true, 'double');
    const load = name => name === 'double-vm' ? reused : read(name);
    assert.throws(() => verifyRaceTrials(load), /independent/);
  }
});
