// A second reader watches the displaced payment return to the active
// chain. Rebuild both journal digests from the same signed transaction.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { checkSource } from './verify-return-displaced.mjs';
import { archivedGuestVersion, checkSpendingGuest, hasResettledPair } from './verify-spend.mjs';
import { verifyAdvanced } from './verify-return-advanced.mjs';
import { archivedStaleIds, verifyStale, verifyStalePrefixes, verifyStaleTrials } from './verify-return-stale.mjs';

// The original publisher at b7d561d had no stop before directory sync.
// Keep the trial driver and its worker together when replaying that release.
const dev27 = new Map([
  ['lab/settle_trial.py', '10a3dca937252875bd47b0412f2f98827243bd3165886b67b430b34af3ddd983'],
  ['lab/payment_settle.py', '8859c0062e8fece24650329f36db111973adfdb460baec0b07763f3e2a2b35c6'],
]);

function archived(sources) {
  return [...dev27].every(([path, digest]) => sources?.[path] === digest);
}

export function checkCurrentSettleSources(sources) {
  for (const path of dev27.keys()) checkSource(sources, path);
}

// A replay may use a newer guest, but every trial and control in that
// replay must use the same revision. The original publisher requires the
// original guest even when validating an individual report.
export function settlementReader(read) {
  let guest;
  return name => {
    const trial = read(name);
    const sources = trial?.source_sha256;
    checkSpendingGuest(sources, 27);
    guest ??= sources['lab/spend-guest.mjs'];
    assert.equal(sources['lab/spend-guest.mjs'], guest, 'Mixed settlement guest revisions');
    return trial;
  };
}

function checkController(original, miner, tip) {
  const controller = structuredClone(original);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, settlement, steps, supervisor: { starts } } = controller;
  if (!archived(source_sha256)) checkCurrentSettleSources(source_sha256);
  for (const path of dev27.keys()) delete source_sha256[path];
  const { txid, signedDigest, inclusion } = miner;
  assert.ok(inclusion);
  const payment = { version: 1, state: 'confirmed', txid, signedDigest };
  const beforeSha256 = journalHash({ ...payment, height: 107, blockHash: inclusion.hash });
  const afterSha256 = journalHash({ ...payment, height: 109, blockHash: tip });
  assert.equal(controller.lostReply?.journalSha256, beforeSha256);
  assert.notEqual(afterSha256, beforeSha256);

  const reads = [67, 68, 73, 74];
  assert.equal(starts.length, 7);
  assert.equal(steps.length, 9);
  assert.deepEqual(starts.pop(), { mode: 'settle', journalSha256: beforeSha256, reads, exit: 0 });
  assert.deepEqual(steps.pop(), { reads, exit: 0, state: 'confirmed', beforeSha256, afterSha256 });
  assert.deepEqual(settlement, {
    outcome: 'replaced', height: 109, journalSha256: afterSha256,
    directorySynced: true, acknowledged: true, sameFile: false,
  });
  delete controller.settlement;
  return controller;
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 78 && events.every(row => row && typeof row === 'object'));
  if (!hasResettledPair(trial.source_sha256)) {
    assert.ok(!archived(trial.controller?.source_sha256), 'The dev.27 publisher requires its original guest');
    checkSpendingGuest(trial.source_sha256, 29);
  }

  // Require fresh pending reads from B and the same online wallet before
  // the miner can move the original transaction out of its pool.
  assert.deepEqual(events.slice(67, 69), events.slice(65, 67));
  const miner = events[67];
  const { tip } = events[69];
  const { utxoHash } = events[71];
  for (const value of [tip, utxoHash]) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 109, tip, chainwork: 'dc'.padStart(64, '0'), pending: 0 };
  assert.deepEqual(events[69], { ...events[52], event: 'mine-return', ...active });

  // Each node must recover its own confirmed balance, identity and link
  // state while retaining the inactive proof for the displaced block.
  const observations = events.slice(53, 58).map(row => ({
    ...row, ...active, event: 'resettled', utxoHash, previous: miner.tip, replacement: miner.previous,
    inclusion: miner.inclusion, tipTransactions: 2, parentTransactions: 1, replacementTransactions: 1,
    feeSats: 2_910,
  }));
  assert.deepEqual(events.slice(70, 75), observations);

  // Check the actual terminal chain before replaying the refusal at 108.
  const halts = events.slice(75).map(row => {
    const { height, tip, chainwork, pending } = row;
    assert.deepEqual({ height, tip, chainwork, pending }, active);
    return { ...row, height: 108, tip: miner.tip, chainwork: miner.chainwork, pending: 1 };
  });
  const controller = checkController(trial.controller, miner, tip);
  return { ids: [tip, utxoHash], run: { ...trial, events: [...events.slice(0, 67), ...halts], controller } };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent settlement observations');
  return ids;
}

export function verifySettle(trial, vm, fork) {
  const { run, ids } = project(trial);
  return independent([...verifyStale(run, vm, fork), ...ids]);
}

export function verifySettleTrials(read, suffix = '') {
  return verifySettlePrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifySettlePrefixes(read, suffix) {
  let revision;
  const ids = verifyStalePrefixes(name => {
    const { run: trial, ids: continuation } = read(name);
    const version = archived(trial?.controller?.source_sha256) ? 'dev.27'
      : archivedGuestVersion(trial?.source_sha256) ?? 'current';
    revision ??= version;
    assert.equal(version, revision, 'Mixed settlement script revisions');
    const prefix = project(trial);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedStaleIds()]);
  return ids;
}

function readArchive(name) {
  const trial = JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.27/${name}.json`, import.meta.url)));
  if (name.startsWith('fork-')) {
    assert.ok(archived(trial.controller?.source_sha256), 'Expected the original dev.27 settlement scripts');
  }
  assert.ok(hasResettledPair(trial.source_sha256), 'Expected the original dev.27 spending scripts');
  return trial;
}

export function archivedSettleIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    ids.push(...verifyAdvanced(readArchive(`active-${id}-proc`), false, fork));
    for (const vm of [false, true]) {
      const suffix = `${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifySettle(readArchive('fork-' + suffix), vm, fork));
      ids.push(...verifyStale(readArchive('control-' + suffix), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyArchive(read = readArchive) {
  const load = settlementReader(read);
  const ids = verifySettleTrials(load);
  const controls = verifyStaleTrials(name => load(name.replace('fork-', 'control-')), '-proc');
  independent([...ids, ...controls, ...archivedStaleIds()]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified the original pending return at 108 and its replacement receipt at 109.');
}
