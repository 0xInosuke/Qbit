import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_reconcile_ack.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });
const messages = stdout => stdout.split('\n').filter(Boolean).map(row => JSON.parse(row));

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.23/fork-${fork}-${topology}.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(url));
  const replies = controller.steps.at(-1).reads.map(i => events[i]);
  const [, , miner, wallet] = replies;
  const { signedDigest, txid } = controller.before;
  const journal = (blockHash, height) => line({ blockHash, height, signedDigest, state: 'confirmed', txid, version: 1 });
  const before = journal(miner.branch.orphan, 105);
  const after = journal(miner.tip, 107);
  const journalSha256 = hash(after);
  assert.equal(journalSha256, controller.reconciliation.journalSha256);

  const dir = mkdtempSync(join(tmpdir(), 'qbit-lost-reply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, after, { flag: 'wx', mode: 0o600 });
  const args = ['-I', '-B', worker, wallet.id, path, 'recover'];
  const options = { cwd: dir, env: {}, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' };
  const requests = [{ mode: 'recover-confirmed', journalSha256 }, lookup('B'), lookup(wallet.id)];
  const receipt = { result: 'confirmed', height: 107, outcome: 'reused', journalSha256 };
  return { dir, path, args, options, miner, wallet, replies, requests, receipt, before, after };
}

function snapshot({ path, dir }) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path), files: readdirSync(dir) };
}

function recover(trial, { success = false, count = 3, input = line(trial.miner) + line(trial.wallet) } = {}) {
  const before = snapshot(trial);
  const result = spawnSync('python3', trial.args, { ...trial.options, input });
  assert.ifError(result.error);
  assert.equal(result.status, success ? 0 : 1, result.stderr);
  assert.equal(result.stderr, success ? '' : 'Payment receipt recovery stopped.\n');
  const expected = trial.requests.slice(0, count);
  if (success) expected.push(trial.receipt);
  assert.deepEqual(messages(result.stdout), expected);
  assert.deepEqual(snapshot(trial), before);
}

function instrument(trial, setup) {
  trial.args.splice(2, 0, '-c', `
import fcntl, os, runpy, signal, stat, sys
sys.argv.pop(0)
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
${setup}
runpy.run_path(sys.argv[0], run_name='__main__')
`);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`lost receipt recovery reuses the synced journal on ${topology} fork ${fork.toUpperCase()}`, t => {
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

for (const [reason, index, change] of [
  ['different active tip', 0, row => { row.tip = hash('other'); }],
  ['different transaction', 0, row => { row.txid = hash('other'); }],
  ['different signed bytes', 0, row => { row.signedDigest = hash('other'); }],
  ['repeated hash', 0, row => { row.branch.block105 = row.tip; }],
  ['active orphan', 0, row => { row.branch.orphanConfirmations = 1; }],
  ['unrelated parent', 0, row => { row.previous = hash('other'); }],
  ['wrong chainwork', 0, row => { row.chainwork = 'd6'.padStart(64, '0'); }],
  ['boolean confirmation count', 0, row => { row.confirmations = true; }],
  ['wallet on miner', 0, row => { row.walletCount = 1; }],
  ['unlocked wallet', 1, row => { row.walletLocked = false; }],
  ['missing wallet confirmation', 1, row => { row.walletConfirmations = 0; }],
  ['pending funds', 1, row => { row.pendingSats = 1; }],
  ['incorrect balance', 1, row => { row.spendableSats++; }],
  ['different UTXO set', 1, row => { row.utxoHash = hash('other'); }],
  ['different branch', 1, row => { row.branch.block105 = hash('other'); }],
  ['duplicate guest', 1, (row, miner) => { row.boot = miner.boot; }],
  ['unexpected guest channel', 1, row => { row.channels = []; }],
  ['mixed guest and process', 1, row => { delete row.boot; delete row.channels; }],
]) {
  test(`lost receipt recovery refuses a reply with ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(index === 0 ? trial.miner : trial.wallet, trial.miner);
    recover(trial, { count: index + 2 });
  });
}

test('lost receipt recovery requires both complete replies with unique fields', t => {
  const trial = fixture(t);
  recover(trial, { input: '', count: 2 });
  const wallet = line(trial.wallet);
  for (const suffix of ['', wallet.trimEnd(), wallet.replace('{', '{"pending":0,')]) {
    recover(trial, { input: line(trial.miner) + suffix });
  }
});

test('only the canonical height 107 confirmation allows fresh lookups', t => {
  const trial = fixture(t);
  const { txid, signedDigest } = trial.miner;
  for (const data of [
    trial.before, line({ signedDigest, state: 'unknown', txid, version: 1 }),
    trial.after.replace('{', '{"height":107,'), trial.after.trimEnd(), trial.after.replace('107,', '107.0,'),
  ]) {
    writeFileSync(trial.path, data);
    recover(trial, { count: 0 });
  }
});

test('a lost receipt cannot be recovered from a public or multiply linked journal', t => {
  const trial = fixture(t);
  chmodSync(trial.path, 0o644);
  recover(trial, { count: 0 });
  chmodSync(trial.path, 0o600);
  linkSync(trial.path, trial.path + '.alias');
  recover(trial, { count: 0 });
});

test('a shared lock prevents a receipt even when both nodes agree', t => {
  const trial = fixture(t);
  instrument(trial, 'fcntl.flock(probe, fcntl.LOCK_SH)');
  recover(trial);
});

test('a byte-identical swap during the final lookup invalidates a lost receipt', async t => {
  const trial = fixture(t);
  const child = spawn('python3', trial.args, trial.options);
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    const read = async () => JSON.parse((await output.next()).value);
    assert.deepEqual(await read(), trial.requests[0]);
    assert.deepEqual(await read(), trial.requests[1]);
    child.stdin.write(line(trial.miner));
    assert.deepEqual(await read(), trial.requests[2]);
    writeFileSync(trial.path + '.new', trial.after, { flag: 'wx', mode: 0o600 });
    renameSync(trial.path + '.new', trial.path);
    const swapped = snapshot(trial);
    child.stdin.end(line(trial.wallet));
    assert.deepEqual(await closed, [1, null]);
    assert.equal((await output.next()).done, true);
    assert.deepEqual(snapshot(trial), swapped);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
});

test('the publisher stops under lock after directory sync and refuses to reply if resumed', t => {
  const trial = fixture(t);
  writeFileSync(trial.path, trial.before);
  trial.args[trial.args.length - 1] = 'publish';
  // Intercept the stop in this unit test. The private trials observe actual kernel signals.
  instrument(trial, `
sync = os.fsync
synced = []
def track(fd):
    sync(fd)
    synced.append('directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
def resume(pid, sig):
    assert pid == os.getpid() and sig == signal.SIGSTOP
    assert synced == ['file', 'directory']
    try:
        fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        print('intercepted stop', file=sys.stderr)
        return
    raise AssertionError('publisher released its exclusive lock')
os.fsync, os.kill = track, resume
`);
  const result = spawnSync('python3', trial.args, { ...trial.options, input: trial.replies.map(line).join('') });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'intercepted stop\nPayment receipt recovery stopped.\n');
  assert.deepEqual(messages(result.stdout), [
    { mode: 'reconcile', journalSha256: hash(trial.before) }, ...trial.replies.map(row => lookup(row.id)),
  ]);
  assert.equal(readFileSync(trial.path, 'utf8'), trial.after);
});
