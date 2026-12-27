import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_settle.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const line = value => JSON.stringify(value) + '\n';

// Extend the saved displacement with a synthetic child for worker fault tests.
// The live trial mines this child on B and checks all three native nodes.
function resettle(pending) {
  const row = structuredClone(pending);
  return {
    ...row, event: 'resettled', height: 109, chainwork: 'dc'.padStart(64, '0'),
    previous: row.tip, replacement: row.previous, tip: hash('new block'), utxoHash: hash('new coins'),
    tipTransactions: 2, parentTransactions: 1, feeSats: 2910, pending: 0, confirmations: 1,
    ...(row.id === 'B' ? {} : {
      spendableSats: row.spendableSats + row.pendingSats, pendingSats: 0, walletConfirmations: 1,
    }),
  };
}

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.26/fork-${fork}-${topology}.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(url));
  const [miner, wallet] = controller.steps.at(-1).reads.map(index => events[index]);
  const replies = [miner, wallet, resettle(miner), resettle(wallet)];
  const { txid, signedDigest } = miner;
  const journal = (height, blockHash) => line({ blockHash, height, signedDigest, state: 'confirmed', txid, version: 1 });
  const before = journal(107, miner.inclusion.hash);
  const after = journal(109, replies[2].tip);
  assert.equal(hash(before), controller.lostReply.journalSha256);

  const dir = mkdtempSync(join(tmpdir(), 'qbit-settle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, before, { mode: 0o600, flag: 'wx' });
  const args = ['-I', '-B', worker, wallet.id, path];
  const requests = [{ mode: 'settle', journalSha256: hash(before) },
    ...['B', wallet.id, 'B', wallet.id].map(node => ({ node, command: 'lookup-return' }))];
  return { args, before, after, dir, path, replies, requests };
}

function run(trial, { success = false, published = success, reads = 4, input, swapped = false } = {}) {
  const { dir, path, args, replies, requests, after } = trial;
  const original = lstatSync(path, { bigint: true });
  const bytes = readFileSync(path, 'utf8');
  const result = spawnSync('python3', args, {
    input: input ?? replies.map(line).join(''), cwd: dir, env: {}, encoding: 'utf8',
    timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stderr, success ? '' : 'Payment settlement stopped.\n');
  const expected = reads ? requests.slice(0, reads + 1) : [];
  if (success) expected.push({ result: 'confirmed', height: 109, journalSha256: hash(after), directorySynced: true });
  assert.deepEqual(result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);
  assert.deepEqual(readdirSync(dir), ['intent.json']);
  assert.equal(readFileSync(path, 'utf8'), published ? after : bytes);
  const { ino, ctimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  assert.equal(mode & 0o777n, 0o600n);
  assert.equal(nlink, 1n);
  if (published || swapped) assert.notEqual(ino, original.ino);
  else assert.deepEqual([ino, ctimeNs], [original.ino, original.ctimeNs]);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`resettlement replaces the receipt exactly once on ${topology} fork ${fork.toUpperCase()}`, t => {
      const trial = fixture(t, fork, topology);
      run(trial, { success: true });
      run(trial, { reads: 0 });
    });
  }
}

for (const [reason, index, mutate] of [
  ['a missing pool entry', 0, row => row.pending = 0],
  ['an active old block', 0, row => row.inclusion.active = true],
  ['a different pending tip', 1, row => row.tip = hash('other')],
  ['a shared guest boot', 1, (row, [miner]) => row.boot = miner.boot],
  ['a changed transaction', 2, row => row.txid = hash('other')],
  ['a changed signed digest', 2, row => row.signedDigest = hash('other')],
  ['a different ancestor', 2, row => row.branch.block106 = hash('other')],
  ['a different inactive block', 2, row => row.inclusion.hash = hash('other')],
  ['an unrelated replacement', 2, row => row.replacement = row.inclusion.hash],
  ['a skipped parent', 2, row => row.previous = row.replacement],
  ['another transaction in the replacement', 2, row => row.replacementTransactions++],
  ['another transaction in the parent', 2, row => row.parentTransactions++],
  ['a missing return in the new tip', 2, row => row.tipTransactions--],
  ['a different fee', 2, row => row.feeSats++],
  ['a boolean confirmation count', 2, row => row.confirmations = true],
  ['an incorrect height', 2, row => row.height++],
  ['unchanged chainwork', 2, (row, [miner]) => row.chainwork = miner.chainwork],
  ['a recycled tip', 2, row => row.tip = row.inclusion.hash],
  ['an unchanged UTXO set', 2, (row, [miner]) => row.utxoHash = miner.utxoHash],
  ['an empty block hash', 2, row => row.tip = '0'.repeat(64)],
  ['a pending transaction', 2, row => row.pending = 1],
  ['an unverified ledger', 2, row => row.verified = false],
  ['a restarted miner', 2, (row, [, wallet]) => row.boot = wallet.boot],
  ['a different wallet tip', 3, row => row.tip = hash('other')],
  ['a different wallet UTXO set', 3, row => row.utxoHash = hash('other')],
  ['an unlocked wallet', 3, row => row.walletLocked = false],
  ['an unconfirmed wallet payment', 3, row => row.walletConfirmations--],
  ['a repeated wallet credit', 3, row => row.spendableSats += 250_000_000],
  ['a pending wallet credit', 3, row => row.pendingSats++],
  ['a missing wallet tunnel', 3, row => row.channels = []],
]) {
  test(`resettlement refuses ${reason} before writing`, t => {
    const trial = fixture(t, 'c', 'vm');
    mutate(trial.replies[index], trial.replies);
    run(trial, { reads: index + 1 });
  });
}

test('resettlement requires an unambiguous final wallet reply', t => {
  const trial = fixture(t);
  const prefix = trial.replies.slice(0, 3).map(line).join('');
  const last = line(trial.replies[3]);
  for (const tail of ['', last.trimEnd(), last.replace('{', '{"feeSats":2910,')]) {
    run(trial, { input: prefix + tail });
  }
});

// Check the real lock and file identity on either side of the rename. A
// failed directory sync can leave new bytes visible but must earn no receipt.
const inject = String.raw`
import fcntl, os, pathlib, runpy, stat, sys
action = sys.argv.pop(1)
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
# Keep the first inode allocated even during a second replacement.
old = os.fstat(os.open(path, os.O_RDONLY))
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
lock, sync = fcntl.flock, os.fsync
calls = []
def swap():
    temp = path.with_suffix('.new')
    temp.write_bytes(path.read_bytes())
    temp.chmod(0o600)
    temp.replace(path)
def check_lock(fd, flags):
    if action == 'before':
        swap()
    lock(fd, flags)
def check_sync(fd):
    try:
        lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('missing exclusive lock')
    directory = stat.S_ISDIR(os.fstat(fd).st_mode)
    assert os.path.samestat(old, path.stat()) != directory
    calls.append('directory' if directory else 'file')
    if action == calls[-1]:
        raise OSError('injected sync failure')
    sync(fd)
    if directory and action == 'after':
        swap()
if action == 'busy':
    lock(probe, fcntl.LOCK_SH)
fcntl.flock, os.fsync = check_lock, check_sync
runpy.run_path(sys.argv[0], run_name='__main__')
assert calls == ['file', 'directory']
`;

for (const action of ['success', 'busy', 'before', 'file', 'directory', 'after']) {
  test(`resettlement checks publication order and file identity under lock (${action})`, t => {
    const trial = fixture(t);
    trial.args.splice(2, 0, '-c', inject, action);
    run(trial, {
      success: action === 'success', swapped: action === 'before',
      published: ['success', 'directory', 'after'].includes(action),
    });
  });
}
