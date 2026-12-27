import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const line = row => JSON.stringify(row) + '\n';

// Pair historical replies from independent stages to exercise the worker
// without starting a network. The live driver controls the actual mining.
function fixture(t, peer = 'C') {
  const name = peer === 'C' ? 'fork-a-vm' : 'fork-c-proc';
  const source = new URL(`evidence/v0.12-dev.14/${name}.json`, cwd);
  const { events } = JSON.parse(readFileSync(source, 'utf8'));
  const find = (id, event) => events.find(row => row.id === id && row.event === event);
  const { signedDigest, txid } = find('C', 'spend-pending').spend;
  const anchor = structuredClone(find(peer, 'rolled-back').branch);
  const miner = find('B', 'reconfirmed');
  const journal = {
    unknown: line({ signedDigest, state: 'unknown', txid, version: 1 }),
    pending: line({ signedDigest, state: 'pending', txid, version: 1 }),
    confirmed: line({ blockHash: miner.tip, height: 105, signedDigest, state: 'confirmed', txid, version: 1 }),
  };
  const dir = mkdtempSync(join(tmpdir(), 'qbit-bounded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, journal.unknown, { flag: 'wx', mode: 0o600 });
  return {
    dir, path, peer, journal,
    advanced: [anchor, find('B', 'rolled-back'), find(peer, 'reconfirmed')],
    pending: [anchor, find('B', 'rolled-back'), find(peer, 'rolled-back')],
    final: [anchor, miner, find(peer, 'reconfirmed')],
    detached: [anchor, find('B', 'first-confirmed'), find(peer, 'first-confirmed')],
  };
}

function run(trial, replies, expected = 'rejected') {
  const { dir, path, peer, journal } = trial;
  const before = statSync(path, { bigint: true });
  const bytes = readFileSync(path);
  const child = spawnSync('python3', ['-I', '-B', 'lab/bounded_controller.py', peer, path], {
    cwd, input: replies.map(line).join(''), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  const status = { rejected: 1, deferred: 76, pending: 0, confirmed: 0 }[expected];
  assert.equal(child.status, status, child.stderr || child.stdout);
  assert.equal(child.stderr, status === 1 ? 'Bounded observer stopped.\n' : '');
  const messages = child.stdout.split('\n').filter(Boolean).map(text => JSON.parse(text));
  const reads = ['B', peer].map(node => ({ node, command: 'lookup-return' }));
  if (status === 1) {
    assert.deepEqual(messages, reads.slice(0, messages.length));
  } else {
    assert.deepEqual(messages, [...reads, { result: expected }]);
  }
  const after = statSync(path, { bigint: true });
  if (status === 0) {
    assert.equal(readFileSync(path, 'utf8'), journal[expected]);
  } else {
    // Rewriting the same bytes or replacing the intent also counts as a write.
    for (const key of ['ino', 'mtimeNs', 'ctimeNs']) assert.equal(after[key], before[key], key);
    assert.deepEqual(readFileSync(path), bytes);
  }
  assert.equal(after.mode & 0o777n, 0o600n);
  assert.deepEqual(readdirSync(dir), ['intent.json']);
}

for (const peer of ['A', 'C']) {
  test(`B at 104 and ${peer} at 105 defer without a third lookup until a new observer checks both peers`, t => {
    const trial = fixture(t, peer);
    run(trial, trial.advanced, 'deferred');
    run(trial, trial.final.slice(0, 2));
    run(trial, trial.final, 'confirmed');
    run(trial, trial.advanced);
  });

  test(`matching B and ${peer} at 104 record pending without a block reference`, t => {
    const trial = fixture(t, peer);
    run(trial, trial.pending, 'pending');
    run(trial, trial.final);
  });
}

test('a matching pair must descend from the exact replacement branch', t => {
  const trial = fixture(t);
  const [anchor, miner, wallet] = trial.final;
  for (const key of Object.keys(anchor)) {
    const missing = { ...anchor };
    delete missing[key];
    run(trial, [missing, miner, wallet]);
    run(trial, [{ ...anchor, [key]: 'c'.repeat(64) }, miner, wallet]);
  }
  run(trial, [{ ...anchor, tip: miner.tip }, miner, wallet]);
  run(trial, trial.detached);
});

test('a stale, incomplete or reversed read cannot settle a return', t => {
  const trial = fixture(t, 'A');
  const [anchor, miner, wallet] = trial.final;
  for (const replies of [
    [], [anchor], [anchor, wallet, miner], [anchor, miner, miner],
    [anchor, miner, trial.pending[2]], [anchor, miner, trial.detached[2]],
  ]) run(trial, replies);
});

test('an invalid second tip or altered payment fails instead of deferring', t => {
  const trial = fixture(t);
  for (const change of [
    (b, w) => w.branch.block104 = w.branch.block103,
    (b, w) => w.tip = b.tip,
    (b, w) => w.utxoHash = b.utxoHash,
    (b, w) => w.chainwork = b.chainwork,
    (b, w) => w.walletLocked = false,
    (b, w) => w.wallet.spendableSats--,
    (b, w) => w.spend.signedDigest = b.credit.signedDigest,
    b => b.index.stale = true,
    b => b.index.change.height = 103,
  ]) {
    const replies = structuredClone(trial.advanced);
    change(replies[1], replies[2]);
    run(trial, replies);
  }
});

test('the final confirmation binds the original intent, both indexed outputs and the locked wallet', t => {
  const trial = fixture(t, 'A');
  for (const change of [
    (b, w) => b.spend.txid = w.spend.txid = b.credit.txid,
    (b, w) => b.spend.signedDigest = w.spend.signedDigest = b.credit.signedDigest,
    (b, w) => w.utxoHash = trial.pending[1].utxoHash,
    (b, w) => w.tip = w.branch.orphan,
    (b, w) => w.wallet.pendingSats++,
    (b, w) => w.wallet.receive.payments[0].confirmations++,
    b => b.index.returned.blockHash = b.branch.orphan,
    b => b.index.returned.confirmations = true,
    b => b.index.change.sats--,
    b => b.index.stale = true,
  ]) {
    const replies = structuredClone(trial.final);
    change(replies[1], replies[2]);
    run(trial, replies);
  }
});
