import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const line = row => JSON.stringify(row) + '\n';
const worker = ({ peer, path }) => ['-I', '-B', 'lab/rollback_controller.py', peer, path];

// Prior native observations are unit fixtures only. The child receives one
// journal and the two replies for its own phase, never the expected outcome.
function fixture(t, peer = 'C', start = 'first') {
  const name = peer === 'C' ? 'fork-a-vm' : 'fork-c-proc';
  const source = new URL(`evidence/v0.11-dev.24/${name}.json`, cwd);
  const { events } = JSON.parse(readFileSync(source, 'utf8'));
  const find = (id, event) => events.find(row => row.id === id && row.event === event);
  const { signedDigest, txid } = find('C', 'spend-pending').spend;
  const replies = event => ['B', peer].map(id => find(id, event));
  const confirmed = event => {
    const { height, tip } = find('B', event);
    return line({ blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1 });
  };
  const journal = {
    unknown: line({ signedDigest, state: 'unknown', txid, version: 1 }),
    first: confirmed('first-confirmed'),
    pending: line({ signedDigest, state: 'pending', txid, version: 1 }),
    final: confirmed('reconfirmed'),
  };
  const dir = mkdtempSync(join(tmpdir(), 'qbit-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, journal[start], { mode: 0o600, flag: 'wx' });
  const lookups = ['B', peer].map(node => ({ node, command: 'lookup-return' }));
  return { peer, dir, path, journal, lookups, replies };
}

function run(trial, rows, status) {
  const result = spawnSync('python3', worker(trial), {
    cwd, input: rows.map(line).join(''), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stderr, status === 0 ? '' : 'Rollback controller stopped.\n');
  return result.stdout.split('\n').filter(Boolean).map(text => JSON.parse(text));
}

function reject(trial, rows, beforeRead = false) {
  const { path, dir, lookups } = trial;
  const before = statSync(path, { bigint: true });
  const bytes = readFileSync(path);
  const names = readdirSync(dir);
  const requests = run(trial, rows, 1);
  assert.deepEqual(requests, beforeRead ? [] : lookups.slice(0, requests.length));
  const after = statSync(path, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(dir), names);
}

function checkRecord({ path, dir, journal }, phase) {
  assert.equal(readFileSync(path, 'utf8'), journal[phase]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['intent.json']);
}

for (const peer of ['C', 'A']) {
  test(`a durable rollback survives SIGKILL and requires fresh B and ${peer} reads before reconfirmation`, async t => {
    const trial = fixture(t, peer, 'unknown');
    const { replies, lookups } = trial;
    const confirmed = [...lookups, { result: 'confirmed' }];
    assert.deepEqual(run(trial, replies('first-confirmed'), 0), confirmed);
    checkRecord(trial, 'first');

    const child = spawn('python3', worker(trial), { cwd, timeout: 5000 });
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    const rows = replies('rolled-back');
    const messages = [];
    try {
      for await (const text of lines) {
        messages.push(JSON.parse(text));
        if (messages.length > rows.length) break;
        child.stdin.write(line(rows[messages.length - 1]));
      }
      assert.deepEqual(messages, [...lookups, { checkpoint: 'rollback-durable' }]);
      checkRecord(trial, 'pending');
    } finally {
      child.kill('SIGKILL');
      lines.close();
    }
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    checkRecord(trial, 'pending');
    reject(trial, replies('first-confirmed'));
    reject(trial, replies('reconfirmed').slice(0, 1));
    assert.deepEqual(run(trial, replies('reconfirmed'), 0), confirmed);
    checkRecord(trial, 'final');
  });
}

test('a late wallet reply cannot overwrite a journal changed during the read', async t => {
  const trial = fixture(t);
  const { path, lookups, journal } = trial;
  const rows = trial.replies('rolled-back');
  const child = spawn('python3', worker(trial), { cwd, timeout: 5000 });
  const closed = once(child, 'close');
  const messages = [];
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const text of lines) {
      const index = messages.length;
      messages.push(JSON.parse(text));
      assert.deepEqual(messages[index], lookups[index]);
      if (index === 1) writeFileSync(path, journal.unknown);
      child.stdin.write(line(rows[index]));
    }
  } finally {
    child.stdin.end();
    lines.close();
  }
  assert.deepEqual(await closed, [1, null]);
  assert.deepEqual(messages, lookups);
  checkRecord(trial, 'unknown');
});

test('rollback needs two complete reads and the exact displaced confirmation', t => {
  const trial = fixture(t);
  const [miner, wallet] = trial.replies('rolled-back');
  for (const rows of [[], [miner], [wallet, miner], [miner, miner], [miner, trial.replies('first-confirmed')[1]]]) {
    reject(trial, rows);
  }
  // Agreement on a different orphan or signed payment is insufficient.
  for (const change of [
    row => row.branch.orphan = 'a'.repeat(64),
    row => row.branch.block103 = row.branch.orphan,
    row => row.branch.block104 = row.branch.block103,
    row => row.spend.signedDigest = row.credit.signedDigest,
    row => row.chainwork = trial.replies('first-confirmed')[0].chainwork,
    row => row.pending = true,
    row => row.verified = 1,
  ]) {
    const rows = structuredClone([miner, wallet]);
    rows.forEach(change);
    reject(trial, rows);
  }
});

test('a stale index or either output retaining a confirmation blocks rollback', t => {
  const trial = fixture(t);
  for (const change of [
    index => index.stale = true,
    index => index.returned.height = 103,
    index => index.change.blockHash = trial.replies('first-confirmed')[0].tip,
    index => index.returned.confirmations = false,
    index => index.change.sats--,
    index => index.returned.txid = index.credit.txid,
  ]) {
    const rows = structuredClone(trial.replies('rolled-back'));
    change(rows[0].index);
    reject(trial, rows);
  }
});

test('reconfirmation rejects an orphan or an output missing from the active block', t => {
  const trial = fixture(t, 'A', 'pending');
  const rows = trial.replies('reconfirmed');
  const [miner] = rows;
  // Both peers and both index entries still agree on the rewritten tip.
  reject(trial, JSON.parse(JSON.stringify(rows).replaceAll(miner.tip, miner.branch.orphan)));
  for (const change of [
    index => index.returned.confirmations = true,
    index => index.returned.height = 103,
    index => index.change.blockHash = miner.branch.orphan,
    index => delete index.change,
  ]) {
    const altered = structuredClone(rows);
    change(altered[0].index);
    reject(trial, altered);
  }
});

test('the locked wallet must agree on the ledger, pending change and return receipt', t => {
  for (const peer of ['A', 'C']) {
    const trial = fixture(t, peer);
    for (const change of [
      row => row.walletLocked = false,
      row => row.utxoHash = row.tip,
      row => row.spend.signedDigest = row.credit.signedDigest,
      row => row.wallet.pendingSats--,
      row => row.wallet.spendableSats++,
      row => row.wallet.receive.payments[0].confirmations++,
    ]) {
      const rows = structuredClone(trial.replies('rolled-back'));
      change(rows[1]);
      reject(trial, rows);
    }
  }
});

test('a controller cannot skip a phase or replay a completed fork', t => {
  for (const [start, event] of [
    ['unknown', 'rolled-back'], ['unknown', 'reconfirmed'], ['first', 'reconfirmed'],
    ['pending', 'first-confirmed'], ['final', 'rolled-back'],
  ]) {
    const trial = fixture(t, 'A', start);
    reject(trial, trial.replies(event));
  }
});

test('unsafe permissions, aliases and noncanonical journals fail before the first read', t => {
  for (const change of [
    ({ dir }) => chmodSync(dir, 0o755),
    ({ path }) => chmodSync(path, 0o644),
    ({ path, dir }) => linkSync(path, join(dir, 'alias')),
    trial => {
      const alias = join(trial.dir, 'alias');
      symlinkSync(trial.path, alias);
      trial.path = alias;
    },
    ({ path, journal }) => writeFileSync(path, journal.first.trimEnd()),
    ({ path, journal }) => writeFileSync(path, journal.first.replace('"version":1', '"version":true')),
    ({ path, journal }) => writeFileSync(path, journal.first.replace('"height":103', '"height":103.0')),
  ]) {
    const trial = fixture(t);
    change(trial);
    reject(trial, trial.replies('rolled-back'), true);
  }
});
