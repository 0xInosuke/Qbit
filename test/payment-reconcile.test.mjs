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

const worker = fileURLToPath(new URL('../lab/payment_reconcile.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const create = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
const lookup = node => ({ node, command: 'lookup-return' });

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.23/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const replies = controller.steps.at(-1).reads.map(index => events[index]);
  const { txid, signedDigest } = controller.before;
  const journal = (height, blockHash) => line({ blockHash, height, signedDigest, state: 'confirmed', txid, version: 1 });
  const before = journal(105, replies[0].branch.orphan);
  const after = journal(107, replies[2].tip);
  assert.equal(hash(before), controller.displaced.journalSha256);
  assert.equal(hash(after), controller.reconciliation.journalSha256);

  const dir = mkdtempSync(join(tmpdir(), 'qbit-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  create(path, before);
  const wallet = replies[1].id;
  const args = ['-I', '-B', worker, wallet, path];
  const options = { cwd: dir, env: {}, timeout: 10_000, encoding: 'utf8' };
  const start = { mode: 'reconcile', journalSha256: hash(before) };
  const requests = [start, ...['B', wallet, 'B', wallet].map(lookup)];
  return { path, dir, before, after, args, options, replies, requests };
}

function checkFile(trial, expected, original) {
  assert.deepEqual(readdirSync(trial.dir), ['intent.json']);
  assert.equal(readFileSync(trial.path, 'utf8'), expected);
  const { ino, ctimeNs, mode, nlink } = lstatSync(trial.path, { bigint: true });
  assert.equal(mode & 0o777n, 0o600n);
  assert.equal(nlink, 1n);
  if (expected === trial.before) {
    assert.deepEqual([ino, ctimeNs], [original.ino, original.ctimeNs]);
  } else {
    assert.notEqual(ino, original.ino);
  }
}

function run(trial, { success = false, published = success, reads = 4, input } = {}) {
  const original = lstatSync(trial.path, { bigint: true });
  const result = spawnSync('python3', trial.args, {
    ...trial.options, input: input ?? trial.replies.map(line).join(''),
  });
  assert.ifError(result.error);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stderr, success ? '' : 'Payment reconciliation stopped.\n');
  const expected = trial.requests.slice(0, 1 + reads);
  if (success) {
    expected.push({ result: 'confirmed', height: 107, journalSha256: hash(trial.after), directorySynced: true });
  }
  assert.deepEqual(result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);
  checkFile(trial, published ? trial.after : trial.before, original);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`payment reconciliation replaces the old confirmation on ${topology} fork ${fork.toUpperCase()}`, t => {
      run(fixture(t, fork, topology), { success: true });
    });
  }
}

for (const [reason, index, change] of [
  ['active old block', 0, row => { row.branch.orphanConfirmations = 1; }],
  ['different pending tip', 1, row => { row.branch.block106 = row.tip = hash('other'); }],
  ['changed return', 2, row => { row.txid = hash('other'); }],
  ['changed signed bytes', 2, row => { row.signedDigest = hash('other'); }],
  ['old confirmation reused', 2, row => { row.tip = row.branch.orphan; }],
  ['changed ancestor', 2, row => { row.branch.block104 = hash('other'); }],
  ['unrelated parent', 2, row => { row.previous = hash('other'); }],
  ['stale UTXO set', 2, (row, replies) => { row.utxoHash = replies[0].utxoHash; }],
  ['unchanged chainwork', 2, (row, replies) => { row.chainwork = replies[0].chainwork; }],
  ['boolean confirmations', 2, row => { row.confirmations = true; }],
  ['inconsistent wallet tip', 3, row => { row.tip = hash('other'); }],
  ['inconsistent wallet UTXO set', 3, row => { row.utxoHash = hash('other'); }],
  ['unlocked wallet', 3, row => { row.walletLocked = false; }],
  ['unconfirmed wallet receipt', 3, row => { row.walletConfirmations = 0; }],
  ['incorrect spendable balance', 3, row => { row.spendableSats++; }],
  ['nonzero pending balance', 3, row => { row.pendingSats = 1; }],
  ['changed wallet boot', 3, (row, replies) => { row.boot = replies[0].boot; }],
  ['unexpected wallet channel', 3, row => { row.channels = []; }],
]) {
  test(`payment reconciliation refuses a write on ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial.replies[index], trial.replies);
    run(trial, { reads: index + 1 });
  });
}

test('reconciliation requires a complete, unambiguous final reply', t => {
  const trial = fixture(t);
  const prefix = trial.replies.slice(0, 3).map(line).join('');
  const wallet = line(trial.replies[3]);
  for (const suffix of ['', wallet.trimEnd(), wallet.replace('{', '{"confirmations":1,')]) {
    run(trial, { input: prefix + suffix });
  }
});

test('unknown and already reconciled records cannot authorize a replacement', t => {
  const trial = fixture(t);
  const { signedDigest, txid } = trial.replies[0];
  for (const bytes of [line({ signedDigest, state: 'unknown', txid, version: 1 }), trial.after]) {
    writeFileSync(trial.path, bytes);
    const original = lstatSync(trial.path, { bigint: true });
    const result = spawnSync('python3', trial.args, { ...trial.options, input: '' });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'Payment reconciliation stopped.\n');
    assert.equal(readFileSync(trial.path, 'utf8'), bytes);
    assert.equal(lstatSync(trial.path, { bigint: true }).ctimeNs, original.ctimeNs);
  }
});

test('a byte-identical replacement during the last lookup stops payment reconciliation', async t => {
  const trial = fixture(t);
  const child = spawn('python3', trial.args, trial.options);
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    const read = async () => JSON.parse((await output.next()).value);
    assert.deepEqual(await read(), trial.requests[0]);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await read(), trial.requests[i + 1]);
      child.stdin.write(line(trial.replies[i]));
    }
    assert.deepEqual(await read(), trial.requests[4]);
    create(trial.path + '.new', trial.before);
    renameSync(trial.path + '.new', trial.path);
    const swapped = lstatSync(trial.path, { bigint: true });
    child.stdin.end(line(trial.replies[3]));
    assert.deepEqual(await closed, [1, null]);
    assert.equal((await output.next()).done, true);
    checkFile(trial, trial.before, swapped);
  } finally {
    child.kill();
    await closed;
  }
});

// Real filesystem calls with a separate lock probe at both sync boundaries.
const inject = String.raw`
import fcntl, os, runpy, stat, sys
action = sys.argv.pop(1)
sys.argv.pop(0)
path = sys.argv[2]
# Keep this inode allocated through the deliberately injected second swap.
old_fd = os.open(path, os.O_RDONLY)
old = os.fstat(old_fd)
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
sync = os.fsync
calls = []
def checked(fd):
    directory = stat.S_ISDIR(os.fstat(fd).st_mode)
    try:
        fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('missing exclusive lock')
    assert os.path.samestat(old, os.stat(path)) != directory
    calls.append('directory' if directory else 'file')
    if action == calls[-1]:
        raise OSError('injected sync error')
    sync(fd)
    if directory and action == 'swap':
        with open(path, 'rb') as src, open('swap', 'xb') as dst:
            dst.write(src.read())
        os.chmod('swap', 0o600)
        os.replace('swap', path)
os.fsync = checked
if action == 'busy':
    fcntl.flock(probe, fcntl.LOCK_SH)
runpy.run_path(sys.argv[0], run_name='__main__')
assert calls == ['file', 'directory']
`;

for (const action of ['success', 'busy', 'file', 'directory', 'swap']) {
  test(`reconciliation enforces sync and acknowledgement order under lock (${action})`, t => {
    const trial = fixture(t);
    trial.args.splice(2, 0, '-c', inject, action);
    run(trial, { success: action === 'success', published: !['busy', 'file'].includes(action) });
  });
}
