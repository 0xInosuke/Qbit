// Both recovering processes exited with a visible but unacknowledged
// confirmation. Check the replacement branch before replaying that prefix.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as coldIds } from './verify-return-cold.mjs';
import {
  verifyArchive as concurrentIds, verifyConcurrent, verifyConcurrentTrials, verifyCurrentConcurrentPair,
} from './verify-return-concurrent.mjs';
import { archivedTakeoverIds } from './verify-return-takeover.mjs';
import { checkSpendingGuest, hasDisplacementPair } from './verify-spend.mjs';

const hosts = { A: '10.17.17.1', B: '10.17.17.2', C: '10.17.17.3' };

export function checkSource(sources, path) {
  const contents = readFileSync(new URL('../' + path, import.meta.url));
  assert.equal(sources?.[path], createHash('sha256').update(contents).digest('hex'), path);
}

function checkBranch(events, vm, fork) {
  assert.ok(Array.isArray(events) && events.length === 53);
  assert.ok(fork === 'A' || fork === 'C');
  const online = fork === 'A' ? 'C' : 'A';
  const miner = events[39];
  assert.ok(miner?.spend && miner.branch && events[43]?.branch);
  const { txid, signedDigest } = miner.spend;
  const { utxoHash, branch: { block105, block106 } } = events[43];
  const ids = [block105, block106, utxoHash];
  for (const value of ids) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0]?.tip);
  }
  const branch = {
    block104: miner.branch.block104, orphan: miner.tip, orphanConfirmations: -1, block105, block106,
  };
  const proof = { branch, verified: true, utxoHash, txid, signedDigest, confirmations: 0 };
  const boots = Object.fromEntries(events.slice(0, 3).map(row => [row?.id, row?.boot]));
  const prior = { height: 105, tip: miner.tip, pending: 0, chainwork: 'd4'.padStart(64, '0') };
  const active = { height: 106, tip: block106, pending: 1, chainwork: 'd6'.padStart(64, '0') };

  function status(id, event, chain, peers, extra = {}) {
    return {
      id, event, ...chain, connections: peers.length, networkactive: event !== 'disconnect' && event !== 'displace',
      ...(vm && { boot: boots[id], channels: [...peers].map(peer => hosts[peer]) }),
      ...(id === 'B' ? { walletCount: 0 } : { walletLocked: true }), ...extra,
    };
  }

  let position = 41;
  function take(id, event, chain, peers, extra) {
    assert.deepEqual(events[position++], status(id, event, chain, peers, extra), id + '.' + event);
  }

  take(fork, 'disconnect', prior, '');
  take('B', 'one-peer', prior, online);
  take(fork, 'displace', active, '', { ...proof, walletConfirmations: 0 });
  take(fork, 'reconnect', active, 'B');
  // Three independent audits precede the two additional cold reader replies.
  for (const id of 'ABCB' + online) {
    const wallet = id !== 'B';
    take(id, 'displaced', active, wallet ? 'B' : 'AC', wallet ? { ...proof, walletConfirmations: 0 } : proof);
  }
  const halts = [];
  for (const id of 'CAB') {
    const peers = id === 'B' ? '' : 'B';
    take(id, 'halt', active, peers, { daemonStopped: true });
    // The common verifier expects a terminal frame at its own boundary.
    // Only the actual shutdown above counts as evidence of stopping at 106.
    halts.push(status(id, 'halt', prior, peers, { daemonStopped: true }));
  }
  return { ids, prefix: [...events.slice(0, 41), ...halts] };
}

function checkController(original) {
  const controller = structuredClone(original);
  assert.ok(Array.isArray(controller?.steps) && Array.isArray(controller.supervisor?.starts));
  const { source_sha256, displaced, race, steps, supervisor: { starts } } = controller;
  verifyCurrentConcurrentPair(source_sha256);
  for (const path of ['lab/displaced_trial.py', 'lab/payment_displaced.py']) {
    checkSource(source_sha256, path);
    delete source_sha256[path];
  }
  assert.equal(steps.length, 6);
  assert.equal(starts.length, 4);
  assert.ok(Array.isArray(race?.outcomes));
  const writer = race.outcomes.indexOf('writer-interrupted');
  assert.ok(writer === 0 || writer === 1);
  const { journalSha256 } = race;
  assert.deepEqual(race.outcomes, writer === 0
    ? ['writer-interrupted', 'peer-interrupted'] : ['peer-interrupted', 'writer-interrupted']);
  assert.deepEqual(displaced, {
    writer, peer: 1 - writer, journalSha256,
    checkpoints: ['after-replace-before-directory-sync', 'after-reuse-before-directory-sync'],
    stops: ['SIGSTOP', 'SIGSTOP'], signals: ['SIGKILL', 'SIGKILL'], locksHeld: [true, true],
    acknowledged: [false, false], outcome: 'displaced', directorySynced: false, sameFile: true,
  });
  // "confirmed" describes unchanged journal bytes. Exit 77 refuses to
  // acknowledge them because the payment now has zero confirmations.
  const reads = [48, 49];
  assert.deepEqual(starts.pop(), { mode: 'check-active', journalSha256, reads, exit: 77 });
  assert.deepEqual(steps.pop(), {
    reads, exit: 77, state: 'confirmed', beforeSha256: journalSha256, afterSha256: journalSha256,
  });

  // Replay only the common journal transitions and pre-interruption reads.
  // Require actual signal exits before adapting the copy for that checker.
  for (const i of [0, 1]) {
    assert.equal(starts[i + 1]?.exit, -9);
    assert.equal(steps[i + 3]?.exit, -9);
    starts[i + 1].exit = steps[i + 3].exit = 0;
    race.outcomes[i] = writer === i ? 'published' : 'reused';
  }
  delete controller.displaced;
  return controller;
}

function project(trial, vm, fork) {
  checkSpendingGuest(trial?.source_sha256, 22);
  const { ids, prefix } = checkBranch(trial.events, vm, fork);
  return { ids, run: { ...trial, events: prefix, controller: checkController(trial.controller) } };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent displacement observations');
  return ids;
}

export function verifyDisplaced(trial, vm, fork) {
  const { ids, run } = project(trial, vm, fork);
  return independent([...verifyConcurrent(run, vm, fork), ...ids]);
}

export function verifyDisplacedTrials(read, suffix = '') {
  return verifyDisplacedPrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

// A longer trial can supply its validated prefix and the identities from
// its continuation. Check both against the same historical observations.
export function verifyDisplacedPrefixes(read, suffix) {
  assert.ok(['', '-proc', '-vm'].includes(suffix), 'Unknown displacement topology');
  const ids = [];
  for (const mode of suffix ? [suffix] : ['-proc', '-vm']) {
    const additions = [];
    const prior = verifyConcurrentTrials(name => {
      const fork = name === 'fork-a' + mode ? 'A' : 'C';
      const vm = mode === '-vm';
      const { run, ids: continuation } = read(name, vm);
      const projected = project(run, vm, fork);
      additions.push(...projected.ids, ...continuation);
      return projected.run;
    }, mode);
    ids.push(...prior, ...additions);
  }
  independent([...ids, ...concurrentIds(), ...archivedTakeoverIds(), ...coldIds()]);
  return ids;
}

function readArchive(name) {
  const url = new URL(`../evidence/v0.12-dev.22/${name}.json`, import.meta.url);
  const trial = JSON.parse(readFileSync(url));
  assert.ok(hasDisplacementPair(trial.source_sha256), 'Expected the original dev.22 spending scripts');
  return trial;
}

export function archivedDisplacementIds() {
  const ids = [];
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = `fork-${fork.toLowerCase()}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyDisplaced(readArchive(name), vm, fork));
    }
  }
  return ids;
}

export function verifyArchive() {
  return verifyDisplacedTrials(readArchive);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified a second reorganization, a pending return and rejection of the old confirmation.');
}
