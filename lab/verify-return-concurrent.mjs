// Both recovery processes saw the unresolved intent before either could write.
// Their order in the event stream does not determine which took the lock first.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyAck } from './verify-return-ack.mjs';
import { journalHash } from './verify-return-controller.mjs';
import { verifySupervisor, verifySupervisorTrials } from './verify-return-supervisor.mjs';

// The driver and recovery worker changed together. Never accept one
// script from an archived release and the other from a different tree.
const dev19 = {
  'lab/payment_concurrent.py': '922ef2fb34701a5f505fcdad37b4dc752c82ad7a4a502ec9e08fc4d7792ba1d0',
  'lab/concurrent_trial.py': '022c418eb1fddc511de4ead4cda981042e703c8c860bd3c51e52a3e56942416b',
};
const dev20 = {
  'lab/payment_concurrent.py': '3085255d9482bfc36446c1498918c5b78de5e7265ac745ffe354c41fcda726c9',
  'lab/concurrent_trial.py': 'cbf6636e99711ee0444df687d544eb6f09994024091c7dd20bb354ba86303f37',
};

function matchesPair(sources, pair) {
  return Object.entries(pair).every(([path, hash]) => sources?.[path] === hash);
}

export function hasArchivedTakeoverPair(sources) {
  return matchesPair(sources, dev20);
}

function verifySource(sources, path) {
  const bytes = readFileSync(new URL('../' + path, import.meta.url));
  assert.equal(sources?.[path], createHash('sha256').update(bytes).digest('hex'), path);
}

export function verifyCurrentConcurrentPair(sources) {
  for (const path of Object.keys(dev19)) verifySource(sources, path);
}

function projectSupervisor(trial) {
  const { events, controller, ...run } = structuredClone(trial ?? {});
  assert.ok(Array.isArray(events) && Array.isArray(controller?.steps));
  const { race, steps, supervisor, source_sha256, ...journal } = controller;
  assert.ok(source_sha256 && Array.isArray(supervisor?.starts));
  assert.equal(steps.length, 5);
  assert.equal(supervisor.starts.length, 3);
  verifySource(source_sha256, 'lab/payment_ack.py');
  if (!matchesPair(source_sha256, dev19) && !hasArchivedTakeoverPair(source_sha256)) {
    verifyCurrentConcurrentPair(source_sha256);
  }
  for (const path of ['lab/payment_ack.py', ...Object.keys(dev19)]) delete source_sha256[path];

  // Derive both read pairs from the native timeline. The routine wallet
  // audit between the first two replies cannot count as a worker lookup.
  const interrupted = events.findIndex(row => row?.id === 'B' && row.event === 'reconfirmed');
  const halt = events.findIndex(row => row?.id === 'C' && row.event === 'halt');
  assert.ok(interrupted >= 0 && halt === interrupted + 7, 'Missing recovery observations');
  const first = [interrupted + 2, halt - 3];
  const second = [halt - 2, halt - 1];
  const [miner, wallet] = first.map(i => events[i]);
  assert.equal(miner?.index?.readBlocks, 0);
  assert.deepEqual(events[second[0]], miner, 'Concurrent miner views disagree');
  assert.deepEqual(events[second[1]], wallet, 'Concurrent wallet views disagree');

  assert.ok(miner.spend, 'Missing signed return');
  const { txid, signedDigest } = miner.spend;
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const beforeSha256 = journalHash(before);
  const afterSha256 = journalHash({ ...before, state: 'confirmed', height: miner.height, blockHash: miner.tip });
  assert.deepEqual(steps.slice(3), [first, second].map(reads => ({
    reads, exit: 0, state: 'confirmed', beforeSha256, afterSha256,
  })));
  assert.deepEqual(supervisor.starts.slice(1), [first, second].map(reads => ({
    mode: 'recover', journalSha256: beforeSha256, reads, exit: 0,
  })));
  assert.deepEqual(race, {
    blocked: [0, 1],
    outcomes: race?.outcomes?.[0] === 'published' ? ['published', 'reused'] : ['reused', 'published'],
    sameFile: true, journalSha256: afterSha256,
  });

  // The two recoveries agree. Replay the common interrupted payment and
  // the first pair against the full single-supervisor checks.
  return {
    ...run, events: events.toSpliced(second[0], 2),
    controller: {
      ...journal, source_sha256, steps: steps.slice(0, 4),
      supervisor: { ...supervisor, starts: supervisor.starts.slice(0, 2) },
    },
  };
}

export function verifyConcurrent(run, vm, fork) {
  return verifySupervisor(projectSupervisor(run), vm, fork);
}

const archive = version => name => {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
};

export function verifyConcurrentTrials(read, suffix = '') {
  const ids = verifySupervisorTrials(name => projectSupervisor(read(name)), suffix);
  // The shared replay already checks all trials through dev.16.
  const all = [...ids];
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      all.push(...verifySupervisor(archive(17)(name), vm, fork));
      all.push(...verifyAck(archive(18)(name), vm, fork));
    }
  }
  assert.equal(new Set(all).size, all.length, 'Expected independent concurrent recovery trials');
  return ids;
}

export function verifyArchive() {
  const read = archive(19);
  return verifyConcurrentTrials(name => {
    const trial = read(name);
    assert.ok(matchesPair(trial.controller?.source_sha256, dev19), 'Expected the original dev.19 recovery scripts');
    return trial;
  });
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two contending recoveries, one confirmation write and a shared journal.');
}
