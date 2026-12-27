import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const worker = ['-I', '-B', 'lab/payment_controller.py', 'settle'];
const lookups = ['B', 'C'].map(node => ({ node, command: 'lookup-return' }));
const line = row => JSON.stringify(row) + '\n';

// Use the earlier native ledger observations as fixtures. The worker sees
// only its pending journal and responses to its own two read requests.
function fixture(t, mode, topology = 'proc') {
  const source = new URL(`evidence/v0.12-dev.11/${mode}-${topology}.json`, cwd);
  const { controller, events } = JSON.parse(readFileSync(source, 'utf8'));
  const { signedDigest, txid } = controller.before;
  const rows = mode === 'control'
    ? events.filter(row => ['recheck-replacement', 'hold-return'].includes(row.event))
    : events.filter(row => row.event === 'reconfirmed' && row.id !== 'A');
  assert.deepEqual(rows.map(row => row.id), ['B', 'C']);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-settle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  const pending = line({ signedDigest, state: 'unknown', txid, version: 1 });
  writeFileSync(path, pending, { mode: 0o600, flag: 'wx' });
  const original = statSync(path, { bigint: true });
  function checkJournal(blockHash) {
    const expected = blockHash
      ? line({ blockHash, height: 105, signedDigest, state: 'confirmed', txid, version: 1 })
      : pending;
    assert.deepEqual(readdirSync(dir), ['intent.json']);
    assert.equal(readFileSync(path, 'utf8'), expected);
    const current = statSync(path, { bigint: true });
    assert.equal(current.mode & 0o777n, 0o600n);
    if (!blockHash) {
      assert.equal(current.ino, original.ino);
      assert.equal(current.mtimeNs, original.mtimeNs);
    }
  }
  return { path, rows, events, checkJournal };
}

function settle(path, replies) {
  const result = spawnSync('python3', [...worker, path], {
    cwd, input: replies.map(line).join(''), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const messages = result.stdout.split('\n').filter(Boolean).map(value => JSON.parse(value));
  return { status: result.status, messages };
}

function reject(trial, replies, count = replies.length) {
  assert.deepEqual(settle(trial.path, replies), { status: 1, messages: lookups.slice(0, count) });
  trial.checkJournal();
}

for (const mode of ['single', 'double', 'control']) {
  test(`settlement queries both peers and records only an active block in the ${mode} case`, t => {
    const result = mode === 'control' ? 'unknown' : 'confirmed';
    for (const topology of ['proc', 'vm']) {
      const { path, rows, checkJournal } = fixture(t, mode, topology);
      assert.deepEqual(settle(path, rows), { status: 0, messages: [...lookups, { result }] });
      checkJournal(mode === 'control' ? null : rows[0].tip);
      if (result === 'confirmed') {
        assert.deepEqual(settle(path, []), { status: 1, messages: [] });
        checkJournal(rows[0].tip);
      }
    }
  });
}

test('neither a mined return nor an empty pool can settle without the other peer', t => {
  for (const mode of ['single', 'control']) {
    const trial = fixture(t, mode);
    const [miner, sender] = trial.rows;
    reject(trial, [], 1);
    reject(trial, [miner], 2);
    reject(trial, [sender]);
    reject(trial, [miner, miner]);
    reject(trial, [{ id: 'B', pending: 0 }]);
  }
});

test('settlement rejects a displaced confirmation even when both nodes name the same old block', t => {
  const trial = fixture(t, 'single');
  const [miner] = trial.rows;
  const previous = trial.events.filter(row => row.event === 'first-confirmed');
  assert.equal(previous[0].tip, miner.branch.orphan);
  assert.equal(previous[0].spend.signedDigest, miner.spend.signedDigest);
  reject(trial, previous, 1);
  // Change the tip everywhere, including the two indexed output receipts.
  const orphan = JSON.parse(JSON.stringify(trial.rows).replaceAll(miner.tip, miner.branch.orphan));
  reject(trial, orphan, 1);
});

test('the miner must prove the journaled bytes and current indexed payment before asking C', t => {
  const trial = fixture(t, 'double');
  const [miner] = trial.rows;
  for (const change of [
    row => row.spend.txid = row.credit.txid,
    row => row.spend.signedDigest = row.credit.signedDigest,
    row => row.index.stale = true,
    row => row.index.returned.blockHash = row.branch.orphan,
    row => row.index.returned.confirmations = 0,
    row => row.index.returned.confirmations = true,
    row => row.index.returned.txid = row.credit.txid,
    row => row.index.change.blockHash = row.branch.orphan,
    row => row.index.change.sats++,
    row => delete row.index,
  ]) {
    const row = structuredClone(miner);
    change(row);
    reject(trial, [row]);
  }
});

test('the sender must agree with the miner on the payment, active tip and UTXO set', t => {
  const trial = fixture(t, 'double', 'vm');
  const [miner, sender] = trial.rows;
  for (const change of [
    row => row.tip = row.branch.block104,
    row => row.utxoHash = row.branch.block104,
    row => row.spend.txid = row.credit.txid,
    row => row.spend.signedDigest = row.credit.signedDigest,
    row => row.wallet.pendingSats = row.spend.changeSats,
    row => row.wallet.spendableSats--,
    row => row.accounting.blockHash = row.branch.orphan,
    row => row.accounting.sends = 2,
  ]) {
    const row = structuredClone(sender);
    change(row);
    reject(trial, [miner, row]);
  }
});

test('a lost stream cannot authorize a new send or settle a different pending payment', t => {
  const trial = fixture(t, 'control');
  const [miner, sender] = trial.rows;
  reject(trial, [{ ...miner, delivery: 'received' }]);
  reject(trial, [miner, { ...sender, sendCalls: 2 }]);
  reject(trial, [miner, { ...sender, signedDigest: 'a'.repeat(64) }]);
});

test('a kill between ledger reads leaves an unknown record and requires two fresh lookups', async t => {
  const { path, rows, checkJournal } = fixture(t, 'single');
  const child = spawn('python3', [...worker, path], { cwd, timeout: 5000 });
  const closed = once(child, 'close');
  const requests = [];
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const text of lines) {
      requests.push(JSON.parse(text));
      if (requests.length === 2) break;
      child.stdin.write(line(rows[0]));
    }
  } finally {
    child.kill('SIGKILL');
    lines.close();
  }
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  assert.deepEqual(requests, lookups);
  checkJournal();
  assert.deepEqual(settle(path, rows), { status: 0, messages: [...lookups, { result: 'confirmed' }] });
  checkJournal(rows[0].tip);
});
