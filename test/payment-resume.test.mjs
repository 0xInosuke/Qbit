import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_resume.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const line = row => JSON.stringify(row) + '\n';
const lookup = node => ({ node, command: 'lookup-return' });
const messages = text => text.split('\n').filter(Boolean).map(row => JSON.parse(row));
const stopped = 'Payment resumption stopped.\n';

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.27/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const replies = controller.steps.at(-1).reads.map(index => events[index]);
  const [, , miner, wallet] = replies;
  const { txid, signedDigest } = controller.before;
  const journal = (height, blockHash) => line({ blockHash, height, signedDigest, state: 'confirmed', txid, version: 1 });
  const prior = journal(107, miner.inclusion.hash);
  const visible = journal(109, miner.tip);
  const journalSha256 = hash(visible);
  assert.equal(hash(prior), controller.lostReply.journalSha256);
  assert.equal(journalSha256, controller.settlement.journalSha256);

  const dir = mkdtempSync(join(tmpdir(), 'qbit-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, visible, { flag: 'wx', mode: 0o600 });
  const options = { cwd: dir, env: {}, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' };
  const requests = [{ mode: 'resume', journalSha256 }, lookup('B'), lookup(wallet.id)];
  const receipt = { result: 'confirmed', outcome: 'reused', height: 109, journalSha256, directorySynced: true };
  return { path, dir, prior, visible, miner, wallet, requests, receipt, options, replies };
}

function snapshot({ path, dir }) {
  const { dev, ino, mode, nlink, ctimeNs, mtimeNs } = lstatSync(path, { bigint: true });
  return { dev, ino, mode, nlink, ctimeNs, mtimeNs, bytes: readFileSync(path), entries: readdirSync(dir) };
}

function recover(trial, {
  success = false, count = 3, setup = '', swapped = false, input = line(trial.miner) + line(trial.wallet),
} = {}) {
  const args = ['-I', '-B', worker, trial.wallet.id, trial.path, 'recover'];
  if (setup) args.splice(2, 0, '-c', setup);
  const before = snapshot(trial);
  const result = spawnSync('python3', args, { ...trial.options, input });
  assert.ifError(result.error);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stderr, success ? '' : stopped);
  const expected = trial.requests.slice(0, count);
  if (success) expected.push(trial.receipt);
  assert.deepEqual(messages(result.stdout), expected);
  const after = snapshot(trial);
  if (swapped) {
    assert.notEqual(after.ino, before.ino);
    assert.deepEqual(after.bytes, before.bytes);
  } else {
    assert.deepEqual(after, before);
  }
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`receipt resumption reuses block 109 on ${topology} fork ${fork.toUpperCase()}`, t => {
      const trial = fixture(t, fork, topology);
      recover(trial, { success: true });
      recover(trial, { success: true });
    });
  }
}

for (const [reason, change] of [
  ['a different tip', row => row.tip = hash('another block')],
  ['a changed signed transaction', row => row.signedDigest = hash('other bytes')],
  ['a different transaction ID', row => row.txid = hash('other transaction')],
  ['a different fee', row => row.feeSats++],
  ['an inactive ledger', row => row.networkactive = false],
  ['an unverified UTXO set', row => row.verified = false],
  ['a stale event', row => row.event = 'superseded'],
  ['the wrong height', row => row.height--],
  ['the wrong chainwork', row => row.chainwork = 'da'.padStart(64, '0')],
  ['a confirmed orphan', row => row.branch.orphanConfirmations = 1],
  ['a repeated branch hash', row => row.branch.orphan = row.branch.block105],
  ['a different ancestor', row => row.inclusion.previous = row.branch.block105],
  ['a missing former block', row => delete row.inclusion.hash],
  ['an active former block', row => row.inclusion.active = true],
  ['a numeric active flag', row => row.inclusion.active = 0],
  ['a recycled replacement', row => row.replacement = row.inclusion.hash],
  ['a repeated parent', row => row.previous = row.tip],
  ['an all-zero UTXO hash', row => row.utxoHash = '0'.repeat(64)],
  ['a pending payment', row => row.pending = 1],
  ['a boolean confirmation count', row => row.confirmations = true],
  ['a missing payment', row => row.tipTransactions--],
  ['a second payment', row => row.tipTransactions++],
  ['an extra transaction at 108', row => row.parentTransactions++],
  ['an extra transaction at 107', row => row.replacementTransactions++],
  ['an unexpected field', row => row.approved = true],
]) {
  test(`receipt resumption refuses matching replies with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.miner);
    change(trial.wallet);
    recover(trial, { count: 2 });
  });
}

for (const [reason, change] of [
  ['different branches', row => row.branch.block104 = hash('alternative')],
  ['different replacement blocks', row => row.replacement = hash('replacement')],
  ['different UTXO sets', row => row.utxoHash = hash('wallet view')],
  ['different tip parents', row => row.previous = hash('parent')],
  ['different former blocks', row => row.inclusion.hash = hash('orphan')],
  ['an unlocked wallet', row => row.walletLocked = false],
  ['unconfirmed funds', row => row.walletConfirmations--],
  ['a repeated credit', row => row.spendableSats += 250_000_000],
  ['a pending wallet balance', row => row.pendingSats++],
  ['one boot for both peers', (row, miner) => row.boot = miner.boot],
  ['mixed guest and process replies', row => { delete row.boot; delete row.channels; }],
  ['a missing tunnel', row => row.channels = []],
]) {
  test(`receipt resumption refuses ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial.wallet, trial.miner);
    recover(trial);
  });
}

test('receipt resumption requires two complete and unambiguous messages', t => {
  const trial = fixture(t);
  recover(trial, { input: '', count: 2 });
  const wallet = line(trial.wallet);
  for (const suffix of ['', wallet.trimEnd(), wallet.replace('{', '{"height":109,')]) {
    recover(trial, { input: line(trial.miner) + suffix });
  }
});

test('only a canonical confirmed journal at height 109 allows fresh lookups', t => {
  const trial = fixture(t);
  const { path, visible, prior, miner } = trial;
  for (const bytes of [
    prior, visible.trimEnd(), visible.replace('{', '{"height":109,'), visible.replace('"height":109', '"height":109.0'),
    visible.replace('confirmed', 'unknown'), visible.replace(miner.txid, miner.tip),
    visible.replace(miner.signedDigest, '0'.repeat(64)), visible.padEnd(512, ' '),
  ]) {
    writeFileSync(path, bytes);
    recover(trial, { count: 0 });
  }
});

test('the visible journal must have a private directory and exactly one private file link', t => {
  const trial = fixture(t);
  chmodSync(trial.dir, 0o755);
  recover(trial, { count: 0 });
  chmodSync(trial.dir, 0o700);
  chmodSync(trial.path, 0o644);
  recover(trial, { count: 0 });
  chmodSync(trial.path, 0o600);
  linkSync(trial.path, trial.path + '.other');
  recover(trial, { count: 0 });
});

test('receipt resumption rejects a symlink even when it points to the right bytes', t => {
  const trial = fixture(t);
  renameSync(trial.path, trial.path + '.original');
  symlinkSync(trial.path + '.original', trial.path);
  recover(trial, { count: 0 });
});

// Use a second open directory descriptor to prove that the sync runs
// under an exclusive lock. No file creation or rename is needed here.
for (const action of ['success', 'busy', 'before', 'after', 'sync-error']) {
  test(`receipt resumption holds the publication lock through directory sync (${action})`, t => {
    const trial = fixture(t);
    const setup = `
import fcntl, os, pathlib, runpy, sys
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-2])
action = '${action}'
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
lock, sync, replace = fcntl.flock, os.fsync, os.replace
calls = []
def swap():
    temp = path.with_suffix('.new')
    temp.write_bytes(path.read_bytes())
    temp.chmod(0o600)
    replace(temp, path)
def acquire(fd, flags):
    if action == 'before':
        swap()
    lock(fd, flags)
def directory_sync(fd):
    assert os.path.samestat(os.fstat(fd), os.fstat(probe))
    try:
        lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('directory is not locked')
    calls.append(fd)
    if action == 'sync-error':
        raise OSError('injected directory sync failure')
    sync(fd)
    if action == 'after':
        swap()
def forbidden(*args, **kwargs):
    raise AssertionError('unexpected publication')
if action == 'busy':
    lock(probe, fcntl.LOCK_SH)
fcntl.flock, os.fsync, os.replace = acquire, directory_sync, forbidden
runpy.run_path(sys.argv[0], run_name='__main__')
assert len(calls) == 1
`;
    recover(trial, { setup, success: action === 'success', swapped: ['before', 'after'].includes(action) });
  });
}

test('a stopped publisher holds the lock after rename and cannot acknowledge on SIGCONT', t => {
  const trial = fixture(t);
  writeFileSync(trial.path, trial.prior);
  const original = snapshot(trial);
  const probe = String.raw`
import fcntl, os, pathlib, runpy, signal, stat, sys
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-2])
old = path.stat()
pid = os.fork()
if pid == 0:
    sync = os.fsync
    def trace(fd):
        assert not stat.S_ISDIR(os.fstat(fd).st_mode)
        sync(fd)
        print('file synced', file=sys.stderr, flush=True)
    os.fsync = trace
    runpy.run_path(sys.argv[0], run_name='__main__')
    sys.exit(90)
_, status = os.waitpid(pid, os.WUNTRACED)
assert os.WIFSTOPPED(status)
try:
    assert os.WSTOPSIG(status) == signal.SIGSTOP
    assert not os.path.samestat(old, path.stat())
    directory = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('publisher must hold the lock')
    os.kill(pid, signal.SIGCONT)
    _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == 1
finally:
    if os.WIFSTOPPED(status):
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
`;
  const result = spawnSync('python3', ['-I', '-B', '-c', probe, worker, trial.wallet.id, trial.path, 'publish'], {
    ...trial.options, input: trial.replies.map(line).join(''),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, 'file synced\n' + stopped);
  assert.deepEqual(messages(result.stdout), [
    { mode: 'settle', journalSha256: hash(trial.prior) }, ...trial.replies.map(row => lookup(row.id)),
  ]);
  assert.notEqual(snapshot(trial).ino, original.ino);
  assert.equal(readFileSync(trial.path, 'utf8'), trial.visible);
  recover(trial, { success: true });
});
