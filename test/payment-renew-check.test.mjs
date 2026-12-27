import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_renew_check.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const line = row => JSON.stringify(row) + '\n';
const lookup = node => ({ node, command: 'lookup-return' });

// Give the new process only the saved confirmation at 111. The caller
// supplies each peer's own observation, with no preselected outcome.
function fixture(t, fork = 'a', topology = 'proc', { version = 33, kind = 'fork' } = {}) {
  const url = new URL(`../evidence/v0.12-dev.${version}/${kind}-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest, tip } = events[101];
  const bytes = line({ blockHash: tip, height: 111, signedDigest, state: 'confirmed', txid, version: 1 });
  const journalSha256 = hash(bytes);
  assert.equal(journalSha256, controller.renewal.journalSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-check-renewal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  const [miner, wallet] = controller.steps.at(-1).reads.map(index => events[index]);
  const active = events.slice(103, 105);
  assert.deepEqual([miner.id, wallet.id], ['B', fork === 'a' ? 'C' : 'A']);
  return { dir, path, bytes, journalSha256, miner, wallet, active };
}

function snapshot({ dir, path }) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path, 'utf8'), files: readdirSync(dir) };
}

function check(trial, { code = 1, reads = 2, input, fault } = {}) {
  const { dir, path, journalSha256, miner, wallet } = trial;
  const original = snapshot(trial);
  const args = ['-I', '-B', worker, wallet.id, path];
  if (fault) args.splice(2, 0, '-c', inject, fault);
  const result = spawnSync('python3', args, {
    cwd: dir, env: {}, timeout: 10_000, encoding: 'utf8', input: input ?? line(miner) + line(wallet),
  });
  assert.ifError(result.error);
  assert.equal(result.status, code, result.stderr);
  assert.equal(result.stderr, code === 1 ? 'Renewal check stopped.\n' : '');
  const requests = [{ mode: 'check-renewal', journalSha256 }, lookup('B'), lookup(wallet.id)];
  const expected = reads ? requests.slice(0, reads + 1) : [];
  if (code === 77) expected.push({ result: 'displaced', height: 112, pending: true, exit: 77 });
  if (code === 0) expected.push({ result: 'confirmed', outcome: 'reused', height: 111, journalSha256, directorySynced: true });
  const messages = result.stdout.trimEnd().split('\n').filter(Boolean).map(row => JSON.parse(row));
  assert.deepEqual(messages, expected);
  const after = snapshot(trial);
  if (fault === 'replace') {
    assert.notEqual(after.ino, original.ino);
    assert.equal(after.bytes, original.bytes);
    assert.deepEqual(after.files, original.files);
  } else {
    assert.deepEqual(after, original);
  }
}

for (const fork of ['a', 'c']) {
  test(`an unchanged branch after the interruption permits the same receipt twice (control ${fork})`, t => {
    const trial = fixture(t, fork, 'proc', { kind: 'control' });
    check(trial, { code: 0 });
    check(trial, { code: 0 });
  });

  for (const topology of ['proc', 'vm']) {
    test(`the renewal reader reuses an active 111 after reply loss (${topology} fork ${fork})`, t => {
      check(fixture(t, fork, topology, { version: 32 }), { code: 0 });
    });

    test(`two fresh reads withhold the displaced 111 without a second debit (${topology} fork ${fork})`, t => {
      const trial = fixture(t, fork, topology);
      check(trial, { code: 77 });
      check(trial, { code: 77 });
    });
  }
}

test('the renewal reader refuses disagreement in either direction across the fork', t => {
  const trial = fixture(t);
  const { miner, wallet, active } = trial;
  check(trial, { input: line(miner) + line(active[1]) });
  check(trial, { input: line(active[0]) + line(wallet) });
  check(trial, { input: active.map(line).join(''), code: 0 });
});

test('two peers naming a different active 111 cannot authorize the saved confirmation', t => {
  const trial = fixture(t, 'c', 'proc', { kind: 'control' });
  trial.miner.tip = trial.wallet.tip = hash('unrecorded tip');
  check(trial, { reads: 1 });
});

for (const [reason, change] of [
  ['a different signed return', row => row.signedDigest = hash('another signature')],
  ['an unrelated displaced block', row => row.inclusion.hash = hash('unrelated block')],
  ['an active saved block', row => row.inclusion.active = true],
  ['a repeated parent', row => row.inclusion.previous = row.previous],
  ['an earlier orphan as the replacement', row => row.previous = row.orphan107],
  ['a reused ledger digest', row => row.utxoHash = row.block109],
  ['a malformed branch', row => row.branch.block106 = '0'.repeat(64)],
  ['a missing orphan', row => delete row.orphan109],
  ['a second transaction at 111', row => row.replacementTransactions++],
  ['a second transaction at 112', row => row.tipTransactions++],
  ['a wrong work total', row => row.chainwork = 'e0'.padStart(64, '0')],
  ['a missing return in the pool', row => row.pending = 0],
  ['a boolean count', row => row.confirmations = false],
  ['an unexpected success field', row => row.acknowledged = true],
]) {
  test(`matching peer reports cannot establish a displaced renewal with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.miner);
    change(trial.wallet);
    check(trial, { reads: 1 });
  });
}

for (const [reason, fork, change] of [
  ['two debits', 'a', row => row.debit.sends++],
  ['a second fee', 'a', row => row.debit.feeSats *= 2],
  ['a stale debit', 'a', row => row.debit.blockHash = row.inclusion.hash],
  ['a missing pending output', 'a', row => row.pendingSats = 0],
  ['a spendable pending credit', 'c', row => row.spendableSats += row.pendingSats],
  ['a different parent at 110', 'c', row => row.inclusion.previous = hash('other parent')],
  ['a different ledger digest', 'c', row => row.utxoHash = hash('other ledger')],
  ['an unlocked wallet', 'c', row => row.walletLocked = false],
  ['the miner guest identity', 'c', (row, miner) => row.boot = miner.boot],
  ['a missing guest identity', 'a', row => { delete row.boot; delete row.channels; }],
]) {
  test(`the renewal reader refuses a wallet reporting ${reason}`, t => {
    const trial = fixture(t, fork, 'vm');
    change(trial.wallet, trial.miner);
    check(trial);
  });
}

test('a duplicate field or truncated response cannot prove a renewal decision', t => {
  const trial = fixture(t);
  const { miner, wallet } = trial;
  check(trial, { input: line(miner).replace('{', '{"height":112,'), reads: 1 });
  check(trial, { input: line(miner) + line(wallet).trimEnd() });
  check(trial, { input: line(miner) + line(wallet).replace('{', '{"pending":1,') });
});

test('the renewal reader requires a canonical private 111 record before peer I/O', t => {
  const trial = fixture(t, 'a', 'proc', { version: 32 });
  const { path, bytes } = trial;
  for (const bad of [bytes.replace('":111,', '":109,'), bytes.trimEnd(), bytes.replace('{', '{"height":111,')]) {
    writeFileSync(path, bad);
    check(trial, { reads: 0 });
  }
  writeFileSync(path, bytes);
  chmodSync(path, 0o644);
  check(trial, { reads: 0 });
  chmodSync(path, 0o600);
  linkSync(path, path + '.other');
  check(trial, { reads: 0 });
});

// Probe the directory through a second descriptor. A competing reader
// must block both decisions. Only a valid active receipt needs a sync.
const inject = String.raw`
import fcntl, os, runpy, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
path = sys.argv[2]
probe = os.open('.', os.O_DIRECTORY | os.O_RDONLY)
if fault == 'busy':
    fcntl.flock(probe, fcntl.LOCK_SH)
sync, lock = os.fsync, fcntl.flock
syncs = 0
def inspect_sync(fd):
    global syncs
    assert os.path.samestat(os.fstat(probe), os.fstat(fd))
    assert fault != 'no-sync'
    try:
        lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('directory not locked')
    if fault == 'sync-error':
        raise OSError('failed sync')
    sync(fd)
    syncs += 1
def inspect_lock(fd, mode):
    if fault == 'replace':
        with open(path, 'rb') as old, open(path + '.new', 'xb') as new:
            os.fchmod(new.fileno(), 0o600)
            new.write(old.read())
        os.replace(path + '.new', path)
    return lock(fd, mode)
os.fsync, fcntl.flock = inspect_sync, inspect_lock
try:
    runpy.run_path(sys.argv[0], run_name='__main__')
finally:
    assert syncs == int(fault == 'sync-once')
`;

test('the renewed receipt requires one locked directory sync only while active', t => {
  const trial = fixture(t);
  check(trial, { fault: 'no-sync', code: 77 });
  const input = trial.active.map(line).join('');
  check(trial, { input, fault: 'sync-error' });
  check(trial, { input, fault: 'sync-once', code: 0 });
});

for (const [fault, reason] of [['busy', 'a contended lock'], ['replace', 'a byte-identical replacement']]) {
  test(`${reason} prevents both renewal decisions`, t => {
    const trial = fixture(t);
    check(trial, { fault });
    check(trial, { fault, input: trial.active.map(line).join('') });
    check(trial, { code: 77 });
  });
}
