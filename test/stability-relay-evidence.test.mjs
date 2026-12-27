import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyImportGrace, verifyStability } from '../lab/verify-stability.mjs';

const read = version => JSON.parse(readFileSync(new URL(`../evidence/${version}/stability.json`, import.meta.url)));
const legacy = read('v0.8');
const current = read('v0.12-dev.36');
const relay = 'core/recovery-relay.mjs';
const measurements = run => run.events.filter(row => row.event === 'measurement');

test('native import timing reports bind both driver runs and the old and new relay revisions', () => {
  verifyImportGrace();
  const report = name => JSON.parse(readFileSync(
    new URL('../evidence/v0.12-dev.36/import-' + name + '.json', import.meta.url)));
  for (const edit of [
    (a, b) => { a.relaySha256 = b.relaySha256; },
    (a, b) => { b.driverSha256 = b.relaySha256; },
    (a, b) => { b.slowReply = b.slowImport; },
    (a, b) => { b.slowImport = a.slowImport; },
    (a, b) => { b.slowImport.alternateAnchor = a.tip; },
    (a, b) => { b.slowImport.responseBodyBytes--; },
    (a, b) => { b.utxoHash = a.utxoHash; },
    (a, b) => { b.completedUTC = a.completedUTC; },
    (a, b) => { b.delayMs = b.graceMs; },
    a => { a.stopped = false; },
  ]) {
    const previous = report('previous');
    const current = report('current');
    edit(previous, current);
    assert.throws(() => verifyImportGrace(previous, current), { code: 'ERR_ASSERTION' });
  }
});

test('all three VM stability reports replay without any normalization of the observations', () => {
  const runs = [legacy, current, read('v0.12-dev.37')];
  const originals = structuredClone(runs);
  verifyStability(...runs);
  assert.deepEqual(runs, originals);
});

for (const file of [relay, 'core/relay-transport.mjs']) {
  test('the cancellation trial must identify the current ' + file, () => {
    const latest = read('v0.12-dev.37');
    latest.source_sha256[file] = current.source_sha256[file];
    assert.throws(() => verifyStability(legacy, current, latest), { code: 'ERR_ASSERTION' });
  });
}

test('a repeat of the four-process control must have fresh blocks and the new relay', () => {
  const readImport = n => JSON.parse(readFileSync(
    new URL(`../evidence/v0.12-dev.${n}/import-current.json`, import.meta.url)));
  for (const field of ['relaySha256', 'tip', 'utxoHash', 'completedUTC']) {
    const latest = readImport(37);
    latest[field] = readImport(36)[field];
    assert.throws(() => verifyImportGrace(undefined, undefined, latest), { code: 'ERR_ASSERTION' });
  }
});

function reject(reason, change) {
  test('stability replay rejects ' + reason, () => {
    const [old, fresh] = structuredClone([legacy, current]);
    change(old, fresh);
    assert.throws(() => verifyStability(old, fresh), { code: 'ERR_ASSERTION' });
  });
}

reject('the old relay attached to the new trial', (old, fresh) => {
  fresh.source_sha256[relay] = old.source_sha256[relay];
});
reject('the new relay attached to historical measurements', (old, fresh) => {
  old.source_sha256[relay] = fresh.source_sha256[relay];
});
reject('a missing guest digest even if the relay matches', (old, fresh) => {
  delete fresh.source_sha256['lab/stability-guest.mjs'];
});
reject('a missing historical supervisor number', old => {
  delete measurements(old)[1].pid;
});
reject('a changed historical supervisor number', old => {
  measurements(old)[2].pid++;
});
reject('an unredacted supervisor number in even one new sample', (old, fresh) => {
  measurements(fresh)[1].pid = 1;
});
reject('a null placeholder for a removed field', (old, fresh) => {
  measurements(fresh)[2].pid = null;
});

// Replace an identity consistently within the second trial. Agreement
// among its three nodes alone cannot establish independence.
reject('a payment copied across runs', (old, fresh) => {
  const { txid } = old.events.find(row => row.txid);
  for (const row of fresh.events) if (row.txid) row.txid = txid;
});
reject('a reused recipient on a different payment', (old, fresh) => {
  const { recipient } = old.events.find(row => row.recipient);
  fresh.events.find(row => row.recipient).recipient = recipient;
  fresh.events.find(row => row.txid).event = 'pay ' + recipient;
});
reject('a historical boot reused after restarting C', (old, fresh) => {
  const restarted = run => run.events.find(row => row.event === 'ready' && row.offline);
  const { boot } = restarted(fresh);
  for (const row of fresh.events) if (row.boot === boot) row.boot = restarted(old).boot;
});
reject('a historical final ledger copied by all three nodes', (old, fresh) => {
  const { utxoHash } = old.events.find(row => row.event === 'audit');
  for (const row of fresh.events) if (row.event === 'audit') row.utxoHash = utxoHash;
});

reject('a duplicate at the original rejoin', old => {
  old.events.find(row => row.event === 'rejoin').sync.duplicate++;
});
reject('an unaccounted response from the alternate peer', (old, fresh) => {
  fresh.events.find(row => row.event === 'rejoin').sync.sources[1].bytes++;
});
reject('a rolling counter that reports an extra download', (old, fresh) => {
  fresh.events.find(row => row.event === 'halt' && row.height === 105).totals.received++;
});
reject('a short run labeled as a 24-hour exercise', (old, fresh) => {
  for (const row of measurements(fresh)) row.hours = 24;
});
reject('an incomplete sample instead of inferring resource use from its neighbors', (old, fresh) => {
  delete measurements(fresh)[1].resources[0].relay.cpuTicks;
});
reject('a mismatched measurement clock', (old, fresh) => {
  measurements(fresh)[1].observed_utc = measurements(fresh)[0].observed_utc;
});
reject('a missing guest shutdown', (old, fresh) => {
  fresh.events.at(-1).daemonStopped = false;
});
