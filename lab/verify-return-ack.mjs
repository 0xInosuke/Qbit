// The supervisor wrote a confirmation but died before acknowledging it.
// Its successor must verify the same payment without changing the journal.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { journalHash } from './verify-return-controller.mjs';
import { verifySupervisor, verifySupervisorTrials } from './verify-return-supervisor.mjs';

function projectSupervisor(trial) {
  const { events, controller, ...run } = structuredClone(trial ?? {});
  assert.ok(Array.isArray(events) && Array.isArray(controller?.steps));
  const { commit, steps, supervisor, source_sha256, ...journal } = controller;
  assert.ok(source_sha256 && Array.isArray(supervisor?.starts));
  assert.equal(steps.length, 5);
  assert.equal(supervisor.starts.length, 3);
  for (const path of ['lab/payment_ack.py', 'lab/ack_trial.py']) {
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    assert.equal(source_sha256[path], createHash('sha256').update(bytes).digest('hex'), path);
    delete source_sha256[path];
  }

  // Locate both observations independently of the supervisor's read log.
  // Replies at the same tip can be byte-identical across the restart.
  const firstMiner = events.findIndex(row => row?.id === 'B' && row.event === 'reconfirmed');
  const halt = events.findIndex(row => row?.id === 'C' && row.event === 'halt');
  const write = [firstMiner + 2, halt - 3];
  const replay = [halt - 2, halt - 1];
  assert.ok(firstMiner >= 0 && write[0] < write[1], 'Missing confirmation interval');
  const miner = events[write[0]];
  assert.equal(miner?.index?.readBlocks, 0);
  assert.deepEqual(events[replay[0]], miner, 'Miner changed after the confirmation write');
  assert.deepEqual(events[replay[1]], events[write[1]], 'Wallet changed after the confirmation write');

  assert.ok(miner.spend, 'Missing signed return');
  const { txid, signedDigest } = miner.spend;
  const before = { version: 1, state: 'unknown', txid, signedDigest };
  const intent = journalHash(before);
  const confirmed = journalHash({ ...before, state: 'confirmed', height: miner.height, blockHash: miner.tip });
  assert.deepEqual(commit, {
    checkpoint: 'after-sync-before-ack', stop: 'SIGSTOP', signal: 'SIGKILL',
    journalSha256: confirmed, acknowledged: false, unchangedOnReplay: true,
  });
  assert.deepEqual(steps.slice(3), [
    { reads: write, exit: -9, state: 'confirmed', beforeSha256: intent, afterSha256: confirmed },
    { reads: replay, exit: 0, state: 'confirmed', beforeSha256: confirmed, afterSha256: confirmed },
  ]);
  assert.deepEqual(supervisor.starts.slice(1), [
    { mode: 'recover', journalSha256: intent, reads: write, exit: -9 },
    { mode: 'recover', journalSha256: confirmed, reads: replay, exit: 0 },
  ]);

  // Replay the shared history through the first durable confirmation.
  // Only the final acknowledgment moves back to the writing supervisor.
  return {
    ...run, events: events.toSpliced(replay[0], 2),
    controller: {
      ...journal, source_sha256,
      steps: [...steps.slice(0, 3), { ...steps[3], exit: 0 }],
      supervisor: { ...supervisor, starts: [supervisor.starts[0], { ...supervisor.starts[1], exit: 0 }] },
    },
  };
}

export function verifyAck(run, vm, fork) {
  return verifySupervisor(projectSupervisor(run), vm, fork);
}

const archive = version => name => {
  const url = new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url));
};

export function verifyAckTrials(read, suffix = '') {
  const ids = verifySupervisorTrials(name => projectSupervisor(read(name)), suffix);
  // The shared replay already checks all releases through dev.16.
  const all = [...ids];
  for (const vm of [false, true]) {
    for (const fork of ['A', 'C']) {
      const name = 'fork-' + fork.toLowerCase() + (vm ? '-vm' : '-proc');
      all.push(...verifySupervisor(archive(17)(name), vm, fork));
    }
  }
  assert.equal(new Set(all).size, all.length, 'Expected independent acknowledgment trials');
  return ids;
}

export function verifyArchive() {
  return verifyAckTrials(archive(18));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified a single confirmation write and fresh recovery reads after a lost acknowledgment.');
}
