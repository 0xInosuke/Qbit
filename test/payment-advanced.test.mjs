// Extend saved observations in memory. Live mining runs separately in the private lab.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_advanced.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.24/fork-${fork}-${topology}.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(url));
  const [savedMiner, savedWallet] = events.slice(56, 58);
  const { tip: blockHash, txid, signedDigest } = savedMiner;
  const record = line({ blockHash, height: 107, signedDigest, state: 'confirmed', txid, version: 1 });
  const journalSha256 = hash(record);
  assert.equal(journalSha256, controller.reconciliation.journalSha256);
  function extend(row) {
    return {
      ...row, event: 'advanced', height: 108, tip: hash('new block'), chainwork: 'da'.padStart(64, '0'),
      previous: blockHash, tipTransactions: 1, confirmations: 2, utxoHash: hash('new coinbase'),
      inclusion: { height: 107, hash: blockHash, previous: row.branch.block106, active: true },
      ...(row.id === 'B' ? {} : { walletConfirmations: 2 }),
    };
  }

  const dir = mkdtempSync(join(tmpdir(), 'qbit-advanced-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, record, { flag: 'wx', mode: 0o600 });
  const args = ['-I', '-B', worker, savedWallet.id, path];
  const requests = [{ mode: 'recover-advanced', journalSha256 }, lookup('B'), lookup(savedWallet.id)];
  const receipt = {
    result: 'confirmed', outcome: 'reused', height: 107, tipHeight: 108, confirmations: 2, journalSha256,
  };
  return { dir, path, args, requests, receipt, record, savedMiner, miner: extend(savedMiner), wallet: extend(savedWallet) };
}

function snapshot({ path, dir }) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path), files: readdirSync(dir) };
}

function recover(trial, { success = false, count = 3, input, swap = false } = {}) {
  const before = snapshot(trial);
  const run = spawnSync('python3', trial.args, {
    cwd: trial.dir, env: {}, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    input: input ?? line(trial.miner) + line(trial.wallet),
  });
  assert.ifError(run.error);
  assert.equal(run.status, success ? 0 : 1, run.stderr);
  assert.equal(run.stderr, success ? '' : 'Advanced receipt recovery stopped.\n');
  const expected = trial.requests.slice(0, count);
  if (success) expected.push(trial.receipt);
  assert.deepEqual(run.stdout.trim().split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);
  const after = snapshot(trial);
  if (swap) {
    assert.notEqual(before.ino, after.ino);
    assert.deepEqual(after.bytes, before.bytes);
  } else {
    assert.deepEqual(after, before);
  }
}

function instrument(trial, setup) {
  trial.args.splice(2, 0, '-c', `
import fcntl, os, pathlib, runpy, sys
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
${setup}
runpy.run_path(sys.argv[0], run_name='__main__')
`);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`recovery at 108 reuses the exact 107 record on ${topology} fork ${fork.toUpperCase()}`, t => {
      const trial = fixture(t, fork, topology);
      instrument(trial, `
def forbidden(*args, **kwargs):
    os._exit(90)
os.replace = os.fsync = forbidden
`);
      recover(trial, { success: true });
    });
  }
}

// Both peers can agree and still contradict the saved transaction or block.
for (const [reason, change] of [
  ['an inactive inclusion block', row => { row.inclusion.active = false; }],
  ['a numeric active flag', row => { row.inclusion.active = 1; }],
  ['a different inclusion height', row => { row.inclusion.height = 108; }],
  ['a different confirmed block', row => { row.previous = row.inclusion.hash = hash('other'); }],
  ['a disconnected inclusion block', row => { row.inclusion.previous = row.branch.block105; }],
  ['a tip with another parent', row => { row.previous = hash('other'); }],
  ['a repeated tip hash', row => { row.tip = row.inclusion.hash; }],
  ['an extra transaction at the tip', row => { row.tipTransactions = 2; }],
  ['a boolean transaction count', row => { row.tipTransactions = true; }],
  ['a second inclusion of the return', row => { row.confirmations = 1; }],
  ['an incorrect amount of work', row => { row.chainwork = 'd8'.padStart(64, '0'); }],
  ['an unrelated transaction', row => { row.txid = hash('other'); }],
  ['different signed bytes', row => { row.signedDigest = hash('other'); }],
  ['a pending payment', row => { row.pending = 1; }],
  ['a reactivated orphan', row => { row.branch.orphanConfirmations = 1; }],
  ['a missing ledger check', row => { delete row.verified; }],
  ['unexpected receipt data', row => { row.result = 'confirmed'; }],
]) {
  test(`advanced recovery rejects matching replies with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.miner);
    change(trial.wallet);
    recover(trial, { count: 2 });
  });
}

for (const [reason, change] of [
  ['an inconsistent new tip', wallet => { wallet.tip = hash('other'); }],
  ['a different UTXO set', wallet => { wallet.utxoHash = hash('other'); }],
  ['a different fork', wallet => { wallet.branch.block105 = hash('other'); }],
  ['the wrong wallet', wallet => { wallet.id = 'C'; }],
  ['an unlocked wallet', wallet => { wallet.walletLocked = false; }],
  ['a stale wallet confirmation count', wallet => { wallet.walletConfirmations--; }],
  ['pending funds', wallet => { wallet.pendingSats = 1; }],
  ['a different balance', wallet => { wallet.spendableSats--; }],
  ['the miner guest identity', (wallet, miner) => { wallet.boot = miner.boot; }],
  ['a malformed guest identity', wallet => { wallet.boot = 'invalid'; }],
  ['an unexpected channel', wallet => { wallet.channels = []; }],
  ['a mixed topology', wallet => { delete wallet.boot; delete wallet.channels; }],
]) {
  test(`advanced recovery rejects a wallet reply with ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial.wallet, trial.miner);
    recover(trial);
  });
}

test('advanced recovery requires fresh, complete, unambiguous observations', t => {
  const trial = fixture(t);
  recover(trial, { count: 2, input: line(trial.savedMiner) });
  recover(trial, { count: 2, input: line({ ...trial.miner, walletCount: 1 }) });
  const wallet = line(trial.wallet);
  for (const suffix of ['', wallet.trimEnd(), wallet.replace('{', '{"pending":1,')]) {
    recover(trial, { input: line(trial.miner) + suffix });
  }
});

test('advanced recovery reads only the original canonical private journal', t => {
  const trial = fixture(t);
  const { record, path } = trial;
  for (const data of [record.trimEnd(), record.replace('"height":107', '"height":108'),
    record.replace('confirmed', 'unknown'), record.replace('{', '{"height":107,')]) {
    writeFileSync(path, data);
    recover(trial, { count: 0 });
  }
  writeFileSync(path, record);
  chmodSync(path, 0o644);
  recover(trial, { count: 0 });
  chmodSync(path, 0o600);
  linkSync(path, path + '.alias');
  recover(trial, { count: 0 });
});

test('a competing shared lock blocks the final receipt at 108', t => {
  const trial = fixture(t);
  instrument(trial, `
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(probe, fcntl.LOCK_SH)
`);
  recover(trial);
});

test('a byte-identical swap before the final lock blocks the advanced receipt', t => {
  const trial = fixture(t);
  instrument(trial, `
lock = fcntl.flock
def swap(fd, flags):
    replacement = path.with_suffix('.new')
    replacement.write_bytes(path.read_bytes())
    replacement.chmod(0o600)
    replacement.replace(path)
    lock(fd, flags)
fcntl.flock = swap
`);
  recover(trial, { swap: true });
});
