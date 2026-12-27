import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const reader = fileURLToPath(new URL('../lab/payment_displaced.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });
const create = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });

function snapshot({ path, dir }) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path), files: readdirSync(dir) };
}

// Use the two post-restart replies and rebuild the exact interrupted file.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.22/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url, 'utf8'));
  const [miner, wallet] = controller.steps.at(-1).reads.map(index => events[index]);
  const { txid, signedDigest } = controller.before;
  const blockHash = events[39].tip;
  const bytes = line({ blockHash, height: 105, signedDigest, state: 'confirmed', txid, version: 1 });
  const journalSha256 = hash(bytes);
  assert.equal(journalSha256, controller.race.journalSha256);

  const dir = mkdtempSync(join(tmpdir(), 'qbit-displaced-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'intent.json');
  create(path, bytes);
  const args = ['-I', '-B', reader, wallet.id, path];
  const options = { cwd: dir, env: {}, timeout: 10_000, encoding: 'utf8' };
  const start = { mode: 'check-active', journalSha256 };
  return { args, options, start, dir, path, bytes, miner, wallet };
}

function run(trial, status, expected, input = line(trial.miner) + line(trial.wallet)) {
  const before = snapshot(trial);
  const result = spawnSync('python3', trial.args, { ...trial.options, input });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stderr, status === 77 ? '' : 'Active branch check stopped.\n');
  assert.deepEqual(result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);
  assert.deepEqual(snapshot(trial), before);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`displaced return on ${topology} fork ${fork.toUpperCase()} is reported without syncing or confirming`, t => {
      const trial = fixture(t, fork, topology);
      // Fail on any attempt to sync, even when file bytes would be unchanged.
      trial.args.splice(2, 0, '-c', `
import os, runpy, sys
def forbidden(fd):
    os._exit(90)
os.fsync = forbidden
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
`);
      run(trial, 77, [trial.start, lookup('B'), lookup(trial.wallet.id),
        { result: 'displaced', height: 106, pending: true, exit: 77 }]);
    });
  }
}

for (const [reason, change] of [
  ['an unknown orphan', row => { row.branch.orphan = hash('other 105'); }],
  ['a still-active confirmation', row => { row.branch.orphanConfirmations = 1; }],
  ['the old block as replacement', row => { row.branch.block105 = row.branch.orphan; }],
  ['a mismatched replacement tip', row => { row.branch.block106 = hash('other 106'); }],
  ['a changed payment', row => { row.txid = hash('unrelated payment'); }],
  ['a changed signature digest', row => { row.signedDigest = hash('different bytes'); }],
  ['a boolean pool count', row => { row.pending = true; }],
  ['a boolean confirmation count', row => { row.confirmations = false; }],
  ['a fractional work value', row => { row.chainwork = 214.5; }],
  ['a wallet on the miner', row => { row.walletCount = 1; }],
]) {
  test(`displaced return refuses ${reason} before consulting a wallet`, t => {
    const trial = fixture(t);
    change(trial.miner);
    run(trial, 1, [trial.start, lookup('B')]);
  });
}

for (const [reason, change] of [
  ['a different UTXO set', row => { row.utxoHash = hash('other set'); }],
  ['a different ancestor', row => { row.branch.block104 = hash('other ancestor'); }],
  ['a different replacement block', row => { row.branch.block105 = hash('other 105'); }],
  ['an unlocked wallet', row => { row.walletLocked = false; }],
  ['an old wallet receipt', row => { row.walletConfirmations = 1; }],
  ['a duplicate guest', (row, miner) => { row.boot = miner.boot; }],
  ['an unexpected channel', row => { row.channels = []; }],
]) {
  test(`displaced return refuses a second observation with ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial.wallet, trial.miner);
    run(trial, 1, [trial.start, lookup('B'), lookup('A')]);
  });
}

test('a pending journal cannot initiate a displaced confirmation check', t => {
  const trial = fixture(t);
  const { signedDigest, txid } = trial.miner;
  writeFileSync(trial.path, line({ signedDigest, state: 'unknown', txid, version: 1 }));
  run(trial, 1, []);
});

test('displacement check rejects duplicate keys even with matching values', t => {
  const trial = fixture(t);
  const duplicate = line(trial.wallet).replace('{', '{"pending":1,');
  run(trial, 1, [trial.start, lookup('B'), lookup('C')], line(trial.miner) + duplicate);
});

test('the saved confirmation alone cannot substitute for either fresh reply', t => {
  const trial = fixture(t);
  const miner = line(trial.miner);
  const wallet = line(trial.wallet);
  run(trial, 1, [trial.start, lookup('B')], '');
  for (const incomplete of ['', wallet.trimEnd(), wallet.slice(0, 40)]) {
    run(trial, 1, [trial.start, lookup('B'), lookup('C')], miner + incomplete);
  }
});

test('the reader cannot mix a VM observation with a loopback reply', t => {
  const trial = fixture(t, 'a', 'vm');
  delete trial.wallet.boot;
  delete trial.wallet.channels;
  run(trial, 1, [trial.start, lookup('B'), lookup('C')]);
});

test('a shared directory lock prevents the final displacement decision after both reads', t => {
  const trial = fixture(t);
  // A separate open file description holds a shared lock until this process
  // exits. An exclusive non-blocking lock must fail at the final check.
  trial.args.splice(2, 0, '-c', `
import fcntl, os, runpy, sys
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(probe, fcntl.LOCK_SH)
sys.argv.pop(0)
runpy.run_path(sys.argv[0], run_name='__main__')
`);
  run(trial, 1, [trial.start, lookup('B'), lookup('C')]);
});

test('replacing identical confirmation bytes during the wallet read invalidates the displacement check', async t => {
  const trial = fixture(t);
  const child = spawn('python3', trial.args, trial.options);
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    assert.deepEqual(JSON.parse((await lines.next()).value), trial.start);
    assert.deepEqual(JSON.parse((await lines.next()).value), lookup('B'));
    child.stdin.write(line(trial.miner));
    assert.deepEqual(JSON.parse((await lines.next()).value), lookup('C'));
    create(trial.path + '.new', trial.bytes);
    renameSync(trial.path + '.new', trial.path);
    const before = snapshot(trial);
    child.stdin.end(line(trial.wallet));
    assert.deepEqual(await closed, [1, null]);
    assert.equal((await lines.next()).done, true);
    assert.deepEqual(snapshot(trial), before);
  } finally {
    child.kill();
    await closed;
  }
});
