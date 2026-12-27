import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const line = row => JSON.stringify(row) + '\n';

// Historical records provide individual replies for the isolated worker.
// Only the live trial changes the chain while a lookup is in flight.
function fixture(t, peer = 'C') {
  const name = peer === 'C' ? 'fork-a-vm' : 'fork-c-proc';
  const source = new URL(`evidence/v0.12-dev.13/${name}.json`, cwd);
  const { events } = JSON.parse(readFileSync(source, 'utf8'));
  const find = (id, event) => events.find(row => row.id === id && row.event === event);
  const { signedDigest, txid } = find('C', 'spend-pending').spend;
  const first = find('B', 'first-confirmed');
  const wallet = find(peer, 'rolled-back');
  const anchor = { orphan: first.tip, creditBlock: first.branch.creditBlock };
  const journal = {
    unknown: line({ signedDigest, state: 'unknown', txid, version: 1 }),
    pending: line({ signedDigest, state: 'pending', txid, version: 1 }),
    confirmed: line({ blockHash: first.tip, height: 103, signedDigest, state: 'confirmed', txid, version: 1 }),
  };
  const dir = mkdtempSync(join(tmpdir(), 'qbit-mixed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, journal.unknown, { flag: 'wx', mode: 0o600 });
  const lookups = ['B', peer].map(node => ({ node, command: 'lookup-return' }));
  return {
    peer, path, dir, journal, lookups,
    stable: [{}, first, find(peer, 'first-confirmed')],
    mixed: [{}, first, wallet],
    retry: [anchor, find('B', 'rolled-back'), wallet],
    advanced: [anchor, find('B', 'rolled-back'), find(peer, 'reconfirmed')],
  };
}

function run(trial, rows, expected) {
  const { path, peer, lookups, journal, dir } = trial;
  const before = statSync(path, { bigint: true });
  const bytes = readFileSync(path);
  const child = spawnSync('python3', ['-I', '-B', 'lab/mixed_controller.py', peer, path], {
    cwd, encoding: 'utf8', timeout: 5000, input: rows.map(line).join(''),
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  const messages = child.stdout.split('\n').filter(Boolean).map(text => JSON.parse(text));
  const status = { rejected: 1, retry: 75, pending: 0, confirmed: 0 }[expected];
  assert.equal(child.status, status, child.stderr || child.stdout);
  assert.equal(child.stderr, status === 1 ? 'Mixed-read controller stopped.\n' : '');
  if (status === 1) {
    assert.deepEqual(messages, lookups.slice(0, messages.length));
  } else {
    assert.deepEqual(messages, [...lookups, { result: expected }]);
  }
  const after = statSync(path, { bigint: true });
  if (status === 0) {
    assert.equal(readFileSync(path, 'utf8'), journal[expected]);
  } else {
    // A rewrite of the same bytes would still invalidate an in-flight reader.
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
    assert.deepEqual(readFileSync(path), bytes);
  }
  assert.equal(after.mode & 0o777n, 0o600n);
  assert.deepEqual(readdirSync(dir), ['intent.json']);
}

for (const peer of ['A', 'C']) {
  test(`a fork between B and ${peer} leaves the intent untouched until two fresh replies agree`, t => {
    const trial = fixture(t, peer);
    run(trial, trial.mixed, 'retry');
    run(trial, trial.retry.slice(0, 2), 'rejected');
    run(trial, trial.retry, 'pending');
    run(trial, trial.retry, 'rejected');
  });

  test(`matching B and ${peer} observations can confirm the original payment without a retry`, t => {
    const trial = fixture(t, peer);
    run(trial, trial.stable, 'confirmed');
    run(trial, trial.mixed, 'rejected');
  });
}

test('a mixed pair needs proof that the next branch actually displaced the observed payment', t => {
  const trial = fixture(t);
  for (const change of [
    (b, w) => w.branch.orphan = w.branch.block103,
    (b, w) => w.branch.creditBlock = 'a'.repeat(64),
    (b, w) => w.chainwork = b.chainwork,
    (b, w) => w.tip = b.tip,
    (b, w) => w.utxoHash = b.utxoHash,
    (b, w) => w.spend.signedDigest = w.credit.signedDigest,
    (b, w) => w.walletLocked = false,
    (b, w) => w.wallet.pendingSats--,
    (b, w) => w.pending = true,
    b => b.index.stale = true,
    b => b.index.change.blockHash = null,
  ]) {
    const rows = structuredClone(trial.mixed);
    change(rows[1], rows[2]);
    run(trial, rows, 'rejected');
  }
});

test('same-height conflicts and partial observations cannot authorize a retry', t => {
  const trial = fixture(t);
  const [, miner, wallet] = trial.stable;
  run(trial, [{}, miner, { ...wallet, utxoHash: miner.tip }], 'rejected');
  const tip = trial.mixed[2].branch.block103;
  run(trial, [{}, miner, { ...wallet, tip, branch: { ...wallet.branch, block103: tip } }], 'rejected');
  for (const rows of [[], [{}], [{}, miner], [{}, miner, miner], [{}, wallet, miner]]) {
    run(trial, rows, 'rejected');
  }
});

test('a retry is bound to the common credit block and exact orphan, even when both new replies agree', t => {
  const trial = fixture(t, 'A');
  const [anchor, miner, wallet] = trial.retry;
  for (const wrong of [
    {}, { orphan: anchor.orphan }, { creditBlock: anchor.creditBlock },
    { ...anchor, orphan: 'b'.repeat(64) }, { ...anchor, creditBlock: 'c'.repeat(64) },
    { ...anchor, result: 'pending' }, { ...anchor, tip: miner.tip },
  ]) {
    run(trial, [wrong, miner, wallet], 'rejected');
  }
  run(trial, [anchor, ...trial.stable.slice(1)], 'rejected');
  run(trial, [anchor, ...trial.mixed.slice(1)], 'rejected');
  run(trial, [anchor, miner, trial.stable[2]], 'rejected');
});

test('a second tip change during the retry cannot promote or replace the unknown intent', t => {
  for (const peer of ['A', 'C']) {
    const trial = fixture(t, peer);
    run(trial, trial.mixed, 'retry');
    run(trial, trial.advanced, 'rejected');
    assert.equal(readFileSync(trial.path, 'utf8'), trial.journal.unknown);
  }
});

test('fresh replies must agree with the signed intent, both unconfirmed outputs and the receiving wallet', t => {
  const trial = fixture(t, 'A');
  for (const change of [
    (b, w) => b.spend.signedDigest = w.spend.signedDigest = b.credit.signedDigest,
    (b, w) => w.utxoHash = b.tip,
    (b, w) => w.wallet.spendableSats++,
    (b, w) => w.wallet.receive.payments[0].confirmations++,
    b => b.index.returned.height = 103,
    b => b.index.change.confirmations = false,
    b => b.index.stale = true,
  ]) {
    const rows = structuredClone(trial.retry);
    change(rows[1], rows[2]);
    run(trial, rows, 'rejected');
  }
});
