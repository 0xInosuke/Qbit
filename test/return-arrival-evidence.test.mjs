import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyArrival, verifyArrivalTrials } from '../lab/verify-return-arrival.mjs';
import { verifyCurrentDrop, verifyCurrentDropTrials, verifyDrop } from '../lab/verify-return-drop.mjs';

const deferred = ['single', 'double'];
const modes = [...deferred, 'control'];

function read(name, version = 'v0.12-dev.8') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function currentSources(run) {
  const paths = [...Object.keys(run.source_sha256), 'lab/startup-report.mjs'];
  return Object.fromEntries(paths.map(path => {
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    return [path, createHash('sha256').update(bytes).digest('hex')];
  }));
}

function row(run, event, id) {
  const rows = run.events.filter(r => r.event === event && (!id || r.id === id));
  assert.equal(rows.length, 1, event);
  return rows[0];
}

function trials(check, scenarios = deferred) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of scenarios) {
      const name = mode + '-' + topology;
      const original = read(name);
      verifyArrival(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyArrival(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }
      check({ name, vm, mode, original, reject });
    }
  }
}

test('deferral reserves the original payment without dispatch on the discarded peer', () => {
  trials(({ reject }) => {
    reject(get => get('defer-return').dispatchDeferred = false);
    reject(get => get('defer-return').replyWithheld = true);
    reject(get => get('defer-return').outboundPaused = false);
    reject(get => get('receipt-pending').pending = 1);
    reject(get => get('drop-return').discarded = false);
    reject(get => get('drop-return').txSentBytes = 5428);
    reject(get => get('miner-unlinked').connections++);
    reject(get => get('return-reconnected').peerChanged = false);
    for (const event of ['defer-return', 'drop-return', 'return-reconnected']) {
      reject(get => get(event).sendCalls++);
      reject(get => get(event).delivery = 'received');
    }
  });
});

test('release requires two complete observation windows and a still empty replacement peer', () => {
  trials(({ reject }) => {
    for (const event of ['observe-relay', 'observe-replacement']) {
      reject(get => get(event).elapsedMs = 14999);
      reject(get => get(event).windowMs++);
      reject(get => get(event).automatic = true);
      reject(get => get(event).txReceivedBytes = 5428);
    }
    reject((get, run) => {
      const duration = Date.parse(run.completed_utc) - Date.parse(run.started_utc);
      get('observe-replacement').elapsedMs = duration - get('observe-relay').elapsedMs + 1;
    });
    reject(get => get('observe-replacement').peerChanged = false);
    reject(get => get('observe-replacement').sequence++);
    reject(get => get('observe-replacement').pending++);
    reject((get, { events }) => {
      const [release] = events.splice(events.indexOf(get('release-deferred')), 1);
      events.splice(events.indexOf(get('observe-replacement')), 0, release);
    });
  });
});

test('only the replacement miner can suppress fallback after the withheld reply', () => {
  trials(({ reject, vm }) => {
    for (const event of ['defer-return', 'release-deferred']) {
      reject(get => get(event).previewOnly = false);
      reject(get => get(event).explicitRetry = false);
      reject(get => get(event).walletLocked = false);
    }
    reject(get => get('release-deferred').delivery = 'received');
    reject(get => get('release-deferred').replyWithheld = false);
    reject(get => get('recheck-arrival').retrySuppressed = false);
    reject(get => get('recheck-arrival').delivery = 'unknown');
    reject(get => get('recheck-arrival').event = 'recheck-replacement');
    for (const event of ['recheck-arrival', 'relay-received']) {
      reject(get => get(event).txReceivedBytes = 0);
      reject(get => get(event).txReceivedBytes *= 2);
      reject(get => get(event).sequence++);
      reject(get => get(event).pending--);
      if (vm) reject(get => get(event).channels = [get('ready', 'A').ip]);
    }
    for (const event of ['release-deferred', 'recheck-arrival', 'relay-received', 'relay-sent']) {
      reject(get => get(event).samePeer = false);
      reject((get, { events }) => events.splice(events.indexOf(get(event)), 1));
    }
  });
});

test('one unchanged payment settles once without a fallback, extra debit or fee', () => {
  trials(({ reject, mode }) => {
    for (const event of ['defer-return', 'return-reconnected', 'release-deferred',
      'recheck-arrival', 'relay-received', 'relay-sent']) {
      reject(get => get(event).txid = get('recovered').credit.txid);
      reject(get => get(event).signedDigest = get('recovered').credit.signedDigest);
    }
    for (const event of ['release-deferred', 'relay-sent']) {
      reject(get => get(event).sendCalls++);
      reject(get => get(event).sendCalls--);
    }
    reject((get, { events }) => events.splice(events.indexOf(get('relay-received')), 0,
      { ...get('release-deferred'), event: 'reannounce-return', sendCalls: 2 }));
    reject(get => get('relay-sent').txSentBytes *= 2);
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').spend.feeSats++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats--);
    if (mode === 'double') reject(get => get('reconfirmed', 'C').accounting.sends++);
  });
});

test('the empty recheck control still requires two native calls and one transfer', () => {
  trials(({ original, vm, reject }) => {
    assert.throws(() => verifyCurrentDrop(original, vm, 'double'), assert.AssertionError);
    verifyCurrentDrop({ ...original, source_sha256: currentSources(original) }, vm, 'double');
    reject(get => get('retry-without-reply').sendCalls--);
    reject(get => get('recheck-replacement').retrySuppressed = true);
    reject(get => get('recheck-replacement').pending++);
    reject(get => get('reannounce-return').sendCalls--);
    reject(get => get('relay-sent').sendCalls--);
    reject(get => get('relay-sent').txSentBytes *= 2);
    reject(get => get('reconfirmed', 'C').accounting.sends++);
  }, ['control']);
});

test('deferred trials and controls cannot borrow archived sources, topology or interruption counts', () => {
  trials(({ original, vm, mode, name, reject }) => {
    const old = read(name, 'v0.12-dev.7');
    verifyDrop(old, vm, mode);
    assert.throws(() => verifyCurrentDrop(old, vm, mode), assert.AssertionError);
    // Exercise the earlier schema under current sources without counting
    // those historical observations as an independent trial.
    const fixture = { ...old, source_sha256: currentSources(original) };
    verifyCurrentDrop(fixture, vm, mode);
    assert.throws(() => verifyArrival(fixture, vm, mode), assert.AssertionError);
    assert.throws(() => verifyArrival(old, vm, mode), assert.AssertionError);
    assert.throws(() => verifyDrop(original, vm, mode), assert.AssertionError);
    assert.throws(() => verifyArrival(original, !vm, mode), assert.AssertionError);
    for (const other of [...modes, 'unknown']) {
      if (other !== mode) assert.throws(() => verifyArrival(original, vm, other), assert.AssertionError);
    }
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => run.source_sha256[path] = old.source_sha256[path]);
    }
    // The control is intentionally the dev.7 double scenario. Even that
    // exact trace requires the correct version of the harness for replay.
    if (mode === 'control') {
      assert.throws(() => verifyDrop(original, vm, 'double'), assert.AssertionError);
      const previous = read('double-' + (vm ? 'vm' : 'proc'), 'v0.12-dev.7');
      assert.throws(() => verifyArrival(previous, vm, mode), assert.AssertionError);
    }
  }, modes);
});

test('freshness excludes repeated boots and payment identities from earlier retained trials', () => {
  const historical = name => ({ ...read(name, 'v0.12-dev.7'), source_sha256: currentSources(read(name)) });
  assert.throws(() => verifyCurrentDropTrials(historical), /independent/);
  const ids = verifyArrivalTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const reused = read('double-vm');
  for (const donor of [read('control-vm'), read('control-vm', 'v0.12-dev.7'),
    read('single-proc-retained', 'v0.12-dev.7')]) {
    // Keep each individual trace internally consistent. Only a comparison
    // with earlier trials can detect the reused boot or signed digest.
    const identity = donor.all_guests_powered_off
      ? run => row(run, 'ready', 'B').boot
      : run => row(run, 'recovered').spend.signedDigest;
    const changed = JSON.parse(JSON.stringify(reused).replaceAll(identity(reused), identity(donor)));
    verifyArrival(changed, true, 'double');
    const load = name => name === 'double-vm' ? changed : read(name);
    assert.throws(() => verifyArrivalTrials(load), assert.AssertionError);
  }
});
