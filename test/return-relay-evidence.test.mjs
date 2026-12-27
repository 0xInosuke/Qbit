import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyRelay, verifyRelayTrials } from '../lab/verify-return-relay.mjs';

function read(name, version = 'v0.12-dev.3') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function row(run, event, id) {
  const matches = run.events.filter(e => e.event === event && (!id || e.id === id));
  assert.equal(matches.length, 1, `Expected one ${id ?? ''} ${event}`);
  return matches[0];
}

function trials(check) {
  for (const vm of [false, true]) {
    const topology = vm ? 'vm' : 'proc';
    for (const twice of [false, true]) {
      const name = `${twice ? 'double' : 'single'}-${topology}`;
      const original = read(name);
      const verify = run => verifyRelay(run, vm, twice);
      verify(original);
      function reject(change, base = original) {
        const run = structuredClone(base);
        change((event, id) => row(run, event, id), run);
        assert.notDeepEqual(run, base);
        assert.throws(() => verify(run), assert.AssertionError, `${name} ${change}`);
      }
      check({ original, vm, twice, topology, verify, reject });
    }
  }
}

test('B loses its pool while A and C are both isolated and retains the rollback ledger', () => {
  trials(({ vm, reject }) => {
    reject(get => get('isolate-payer').networkactive = true);
    reject(get => get('miner-crash').connections++);
    reject(get => get('miner-crash').signal = 'SIGTERM');
    reject(get => get('miner-crash').signedDigest = get('recovered').credit.signedDigest);
    reject(get => get('miner-cold').utxoHash = get('first-confirmed', 'B').utxoHash);
    for (const key of ['verified', 'noDump', 'inputUnspent', 'outputsAbsent']) {
      reject(get => get('miner-cold')[key] = false);
    }
    for (const key of ['walletCount', 'pending', 'connections', 'sequence']) {
      reject(get => get('miner-cold')[key]++);
    }
    if (vm) {
      reject(get => get('miner-cold').boot = get('ready', 'C').boot);
      reject(get => get('observe-relay').channels = [get('ready', 'A').ip]);
    }
  });
});

// Exercise both verifier branches in memory regardless of which one occurred
// in the real run. No generated observation is written to the evidence archive.
function outcome(original, automatic) {
  const run = structuredClone(original);
  const observation = row(run, 'observe-relay');
  if (observation.automatic === automatic) return run;
  const { txid, signedDigest, sequence, txSentBytes, txReceivedBytes, ...sender } = row(run, 'relay-sent');
  Object.assign(observation, {
    automatic, pending: automatic ? 1 : 0, sequence: automatic ? sequence : 1,
    txReceivedBytes: automatic ? txSentBytes : 0,
    txid: automatic ? txid : null, signedDigest: automatic ? signedDigest : null,
  });
  const at = run.events.indexOf(observation) + 1;
  if (automatic) run.events.splice(at, 1);
  else run.events.splice(at, 0, {
    ...sender, event: 'retry-return', explicitRetry: true, previewOnly: true, txid, signedDigest,
  });
  return run;
}

test('passive delivery requires matching bytes and an empty observation permits just one explicit retry', () => {
  trials(({ original, verify, reject }) => {
    const passive = outcome(original, true);
    const retry = outcome(original, false);
    verify(passive);
    verify(retry);
    for (const run of [passive, retry]) {
      reject(get => get('observe-relay').automatic = !get('observe-relay').automatic, run);
      reject(get => get('observe-relay').automatic = get('observe-relay').pending, run);
      reject(get => get('observe-relay').windowMs--, run);
      reject(get => get('observe-relay').elapsedMs = 14_999, run);
      const duration = Date.parse(run.completed_utc) - Date.parse(run.started_utc);
      reject(get => get('observe-relay').elapsedMs = duration + 1, run);
      reject(get => get('observe-relay').sequence++, run);
      reject(get => get('observe-relay').txReceivedBytes++, run);
      reject(get => get('observe-relay').txid = get('recovered').credit.txid, run);
      reject(get => get('observe-relay').signedDigest = get('recovered').credit.signedDigest, run);
      reject((get, copy) => copy.events.splice(copy.events.indexOf(get('relay-received')), 0,
        row(retry, 'retry-return')), run);
    }
    reject((get, run) => run.events.splice(run.events.indexOf(get('retry-return')), 1), retry);
    reject(get => get('retry-return').explicitRetry = false, retry);
    reject(get => get('retry-return').previewOnly = false, retry);
    reject(get => get('retry-return').txid = get('recovered').credit.txid, retry);
  });
});

test('only C can supply the original signed return before A rejoins and B mines it once', () => {
  trials(({ original, vm, twice, reject }) => {
    assert.throws(() => verifyRelay(original, vm, !twice), assert.AssertionError);
    reject((get, run) => {
      const [payer] = run.events.splice(run.events.indexOf(get('restore-payer')), 1);
      run.events.splice(run.events.indexOf(get('relay-received')), 0, payer);
    });
    reject(get => get('relay-sent').id = 'A');
    reject(get => get('relay-received').connections = 2);
    reject(get => get('relay-received').sequence++);
    reject(get => {
      for (const event of ['relay-sent', 'relay-received']) {
        get(event).signedDigest = get('recovered').credit.signedDigest;
      }
    });
    reject(get => {
      for (const event of ['relay-received', 'reconfirmed']) get(event, 'B').txReceivedBytes *= 2;
      for (const event of ['relay-sent', 'reconfirmed']) get(event, 'C').txSentBytes *= 2;
    });
    reject(get => get('reconfirmed', 'A').txSentBytes = 5428);
    reject(get => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(get => get('reconfirmed', 'C').wallet.spendableSats -= get('recovered').spend.feeSats);
  });
});

test('relay reports require the current source set and an independent retained-pool control', () => {
  trials(({ topology, reject }) => {
    const prior = read('pending-' + topology, 'v0.12-dev.2').source_sha256;
    reject((_, run) => run.source_sha256 = prior);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs']) {
      reject((_, run) => run.source_sha256[path] = prior[path]);
    }
    for (const path of ['lab/miner-process.mjs', 'core/reannounce.mjs', 'lab/return-relay.mjs']) {
      reject((_, run) => delete run.source_sha256[path]);
    }
  });
  const ids = verifyRelayTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const replace = (name, report) => verifyRelayTrials(key => key === name ? report : read(key));
  assert.throws(() => replace('control-proc', read('pending-proc', 'v0.12-dev.2')), assert.AssertionError);
  assert.throws(() => replace('double-proc', read('control-proc')), assert.AssertionError);
  const reused = read('double-vm');
  const boot = row(read('control-vm'), 'ready', 'B').boot;
  for (const event of reused.events) if (event.id === 'B') event.boot = boot;
  verifyRelay(reused, true, true);
  assert.throws(() => replace('double-vm', reused), assert.AssertionError);
});
