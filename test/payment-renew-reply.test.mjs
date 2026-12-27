import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_renew_reply.py', import.meta.url));
const refused = 'Renewal reply recovery stopped.\n';
const line = row => JSON.stringify(row) + '\n';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });
const messages = output => output.trimEnd().split('\n').filter(Boolean).map(row => JSON.parse(row));

// Replay only the peer observations. The journal and workers are new for each test.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.31/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = controller.before;
  const journal = (blockHash, height) => line({ blockHash, height, signedDigest, state: 'confirmed', txid, version: 1 });
  const publish = controller.steps.at(-2).reads.map(index => events[index]);
  const [miner, wallet] = controller.steps.at(-1).reads.map(index => events[index]);
  const before = journal(publish[0].inclusion.hash, 109);
  const after = journal(miner.tip, 111);
  assert.equal(hash(before), controller.resume.journalSha256);
  assert.equal(hash(after), controller.retry.journalSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-renew-reply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, after, { flag: 'wx', mode: 0o600 });
  const options = { cwd: dir, env: {}, timeout: 10_000, killSignal: 'SIGKILL' };
  const args = action => ['-I', '-B', worker, wallet.id, path, action];
  return { dir, path, options, args, before, after, miner, wallet, publish };
}

function snapshot({ dir, path }) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path, 'utf8'), files: readdirSync(dir) };
}

function recover(trial, { success = false, reads = 2, input, fault } = {}) {
  const { miner, wallet, after, options } = trial;
  const original = snapshot(trial);
  const args = trial.args('recover');
  if (fault) args.splice(2, 0, '-c', inject, fault);
  const result = spawnSync('python3', args, { ...options, input: input ?? line(miner) + line(wallet), encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stderr, success ? '' : refused);
  const journalSha256 = hash(after);
  const requests = [{ mode: 'recover-renewal', journalSha256 }, lookup('B'), lookup(wallet.id)];
  const expected = reads ? requests.slice(0, reads + 1) : [];
  if (success) expected.push({ result: 'confirmed', outcome: 'reused', height: 111, journalSha256, directorySynced: true });
  assert.deepEqual(messages(result.stdout), expected);
  assert.deepEqual(snapshot(trial), original);
}

// A stopped Linux process keeps its open file descriptions and lock.
// Wait for the actual stop, with the worker timeout as an upper bound.
async function waitForStop(child) {
  const status = `/proc/${child.pid}/status`;
  while (child.exitCode === null && child.signalCode === null) {
    if (/^State:\s+T\b/m.test(await readFile(status, 'utf8'))) return;
  }
  assert.fail('writer exited before its post-sync stop');
}

async function loseReply(trial, signal) {
  const { path, before, after, options, publish, wallet } = trial;
  writeFileSync(path, before);
  const original = snapshot(trial);
  const args = trial.args('publish');
  if (signal === 'SIGCONT') args.splice(2, 0, '-c', inject, 'observe');
  const child = spawn('python3', args, options);
  const closed = once(child, 'close');
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  try {
    child.stdin.end(publish.map(line).join(''));
    await waitForStop(child);
    const visible = snapshot(trial);
    assert.equal(visible.bytes, after);
    assert.notEqual(visible.ino, original.ino);
    assert.equal(visible.mode & 0o777n, 0o600n);
    assert.equal(visible.nlink, 1n);
    assert.deepEqual(visible.files, ['intent.json']);
    // This separate reader may observe the published bytes, but must
    // withhold its receipt while the writer owns the publication lock.
    recover(trial);
    assert.ok(child.kill(signal));
    assert.deepEqual(await closed, signal === 'SIGKILL' ? [null, 'SIGKILL'] : [1, null]);
    assert.equal(errors, signal === 'SIGKILL' ? '' : refused);
    assert.deepEqual(messages(output), [
      { mode: 'renew', journalSha256: hash(before) },
      lookup('B'), lookup(wallet.id), lookup('B'), lookup(wallet.id),
    ]);
    assert.deepEqual(snapshot(trial), visible);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`a lost renewal reply at 111 survives two cold retries (${topology} fork ${fork})`, async t => {
      const trial = fixture(t, fork, topology);
      await loseReply(trial, 'SIGKILL');
      recover(trial, { success: true });
      recover(trial, { success: true });
    });
  }
}

test('the writer stops after both syncs and cannot acknowledge on SIGCONT', async t => {
  const trial = fixture(t);
  await loseReply(trial, 'SIGCONT');
  recover(trial, { success: true });
});

test('publishing cannot reuse 111 and recovery cannot publish a displaced 109', t => {
  const trial = fixture(t);
  const original = snapshot(trial);
  const result = spawnSync('python3', trial.args('publish'), {
    ...trial.options, encoding: 'utf8', input: line(trial.miner) + line(trial.wallet),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, refused);
  assert.equal(result.stdout, '');
  assert.deepEqual(snapshot(trial), original);
  writeFileSync(trial.path, trial.before);
  recover(trial, { reads: 0, input: trial.publish.map(line).join('') });
});

test('the reply requires a private canonical confirmation with a single file link', t => {
  const trial = fixture(t);
  const { path, after } = trial;
  for (const bytes of [after.trimEnd(), after.replace('{', '{"version":1,'), after.replace('confirmed', 'unknown')]) {
    writeFileSync(path, bytes);
    recover(trial, { reads: 0 });
  }
  writeFileSync(path, after);
  chmodSync(path, 0o644);
  recover(trial, { reads: 0 });
  chmodSync(path, 0o600);
  linkSync(path, path + '.other');
  recover(trial, { reads: 0 });
});

test('a stale miner or incomplete wallet reply leaves the saved receipt available for a fresh retry', t => {
  const trial = fixture(t);
  const { miner, wallet, publish } = trial;
  recover(trial, { reads: 1, input: line(publish[0]) });
  for (const tail of ['', line(wallet).trimEnd(), line(wallet).replace('{', '{"feeSats":2910,')]) {
    recover(trial, { input: line(miner) + tail });
  }
  recover(trial, { success: true });
});

for (const [reason, fork, change] of [
  ['a second debit', 'a', row => row.debit.sends++],
  ['a second fee', 'a', row => row.debit.feeSats *= 2],
  ['a different signed return', 'a', row => row.signedDigest = hash('other signed bytes')],
  ['an unmatched ledger', 'c', row => row.utxoHash = hash('other ledger')],
  ['a stale credit', 'c', row => row.pendingSats = 250_000_000],
  ['an unlocked wallet', 'c', row => row.walletLocked = false],
  ['one guest answering for both peers', 'c', (row, miner) => row.boot = miner.boot],
]) {
  test(`renewal recovery withholds a receipt for ${reason}`, t => {
    const trial = fixture(t, fork, 'vm');
    change(trial.wallet, trial.miner);
    recover(trial);
  });
}

test('unanimous observations of a competing 111 cannot confirm the saved block', t => {
  const trial = fixture(t, 'c');
  trial.miner.tip = trial.wallet.tip = hash('competing block');
  recover(trial, { reads: 1 });
});

test('a byte-identical replacement during the wallet lookup requires a new recovery', async t => {
  const trial = fixture(t, 'c');
  const { path, after, miner, wallet, options } = trial;
  const child = spawn('python3', trial.args('recover'), options);
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  try {
    assert.deepEqual(await read(), { mode: 'recover-renewal', journalSha256: hash(after) });
    assert.deepEqual(await read(), lookup('B'));
    child.stdin.write(line(miner));
    assert.deepEqual(await read(), lookup(wallet.id));
    writeFileSync(path + '.new', after, { flag: 'wx', mode: 0o600 });
    renameSync(path + '.new', path);
    const replaced = snapshot(trial);
    child.stdin.end(line(wallet));
    assert.deepEqual(await closed, [1, null]);
    assert.equal((await lines.next()).done, true);
    assert.deepEqual(snapshot(trial), replaced);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
  recover(trial, { success: true });
});

// Only the disposable worker is instrumented. Probe a separate descriptor
// to require an exclusive lock during each real sync and at the kernel stop.
const inject = String.raw`
import fcntl, os, runpy, signal, stat, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
sync, kill = os.fsync, os.kill
synced = []
def locked():
    try:
        fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    raise AssertionError('exclusive lock missing')
def inspect_sync(fd):
    locked()
    directory = stat.S_ISDIR(os.fstat(fd).st_mode)
    if directory:
        assert os.path.samestat(os.fstat(probe), os.fstat(fd))
        if fault == 'sync-error':
            raise OSError('injected directory sync failure')
    sync(fd)
    synced.append('directory' if directory else 'file')
def inspect_stop(pid, sig):
    assert pid == os.getpid() and sig == signal.SIGSTOP
    assert synced == ['file', 'directory']
    locked()
    kill(pid, sig)
os.fsync, os.kill = inspect_sync, inspect_stop
runpy.run_path(sys.argv[0], run_name='__main__')
assert synced == ['directory']
`;

test('a failed directory sync withholds the recovery receipt and leaves 111 untouched', t => {
  const trial = fixture(t);
  recover(trial, { fault: 'sync-error' });
  recover(trial, { fault: 'observe', success: true });
});
