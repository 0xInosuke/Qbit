import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_reconfirm.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const line = value => JSON.stringify(value) + '\n';
const encode = rows => rows.map(line).join('');

// Start from the exact on-disk receipt that lost its reply. The saved
// block is the only source of truth supplied to the new process.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.34/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = events[101];
  const receipt = ({ height, tip }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = receipt(events[101]);
  assert.equal(hash(before), controller.renewal.journalSha256);
  const online = fork === 'a' ? 'C' : 'A';
  const [publish, retry] = controller.steps.slice(-2);
  const views = publish.reads.map(index => events[index]);
  const pending = views.slice(0, 2);
  const confirmed = views.slice(2);
  assert.deepEqual(views.map(row => row.id), ['B', online, 'B', online]);
  assert.deepEqual(retry.reads.map(index => events[index]), confirmed);
  const after = receipt(confirmed[0]);
  assert.equal(hash(after), retry.afterSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-reconfirm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, before, { flag: 'wx', mode: 0o600 });
  return { dir, path, online, before, after, pending, confirmed };
}

// Any unexpected command, reply, file replacement or extra output fails
// the test, even when the child exits with the expected status.
function run(trial, { outcome, rows, reads, input, fault } = {}) {
  const { path, dir, online, after, pending, confirmed } = trial;
  const bytes = readFileSync(path, 'utf8');
  const start = lstatSync(path, { bigint: true });
  const files = readdirSync(dir);
  const responses = rows ?? (bytes === after ? confirmed : [...pending, ...confirmed]);
  const args = ['-I', '-B', worker, online, path];
  if (fault) args.splice(2, 0, '-c', instrument, fault);
  const result = spawnSync('python3', args, {
    cwd: dir, env: {}, input: input ?? encode(responses), encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  const displaced = outcome === 'displaced';
  assert.equal(result.status, displaced ? 77 : outcome ? 0 : 1, result.stderr);
  assert.equal(result.stderr, outcome ? '' : 'Reconfirmation stopped.\n');
  const count = reads ?? responses.length;
  const expected = count ? [{ mode: 'reconfirm', journalSha256: hash(bytes) }] : [];
  for (const node of ['B', online, 'B', online].slice(0, count)) expected.push({ node, command: 'lookup-return' });
  if (displaced) expected.push({ result: 'displaced', height: 112, pending: true, exit: 77 });
  else if (outcome) expected.push({
    result: 'confirmed', outcome, height: 113, journalSha256: hash(after), directorySynced: true,
  });
  assert.deepEqual(result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);

  const end = lstatSync(path, { bigint: true });
  const replaced = outcome === 'replaced' || (fault === 'directory' && bytes !== after);
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(readFileSync(path, 'utf8'), replaced ? after : bytes);
  if (replaced || fault === 'swap') {
    assert.notEqual(end.ino, start.ino);
    assert.equal(end.mode & 0o777n, 0o600n);
    assert.equal(end.nlink, 1n);
  } else {
    for (const key of ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'mode', 'nlink']) assert.equal(end[key], start[key]);
  }
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`reconfirmation waits at 112, replaces once at 113 and reuses after restart (${topology} fork ${fork})`, t => {
      const trial = fixture(t, fork, topology);
      run(trial, { outcome: 'displaced', rows: [...trial.pending, ...trial.pending] });
      run(trial, { outcome: 'replaced' });
      run(trial, { outcome: 'reused' });
      run(trial, { outcome: 'reused' });
    });
  }
}

test('reconfirmation cannot skip the pending observations or mix the two branches', t => {
  const trial = fixture(t);
  const { pending, confirmed } = trial;
  run(trial, { rows: confirmed, reads: 1 });
  run(trial, { rows: [...pending, pending[0], confirmed[1]] });
  run(trial, { rows: [...pending, confirmed[0], pending[1]] });
  const conflict = pending.map(row => ({ ...row, tip: hash('new pending branch') }));
  run(trial, { rows: [...pending, ...conflict], reads: 3 });
});

test('both reports of the inactive 111 must match the journal before reconfirmation', t => {
  const trial = fixture(t);
  const [miner, wallet] = trial.pending;
  wallet.inclusion.hash = hash('foreign debit');
  run(trial, { reads: 2 });
  miner.inclusion.hash = wallet.inclusion.hash;
  run(trial, { reads: 1 });
});

for (const [reason, change] of [
  ['the wrong parent at 112', row => row.previous = hash('unrelated tip')],
  ['a changed block at 109', row => row.block109 = hash('different ancestor')],
  ['a changed former inclusion at 109', row => row.orphan109 = hash('different orphan')],
  ['a different earlier branch', row => row.branch.block104 = hash('different block')],
  ['a different former inclusion at 111', row => row.inclusion.hash = hash('different block at 111')],
  ['the former 111 still active', row => row.inclusion.active = true],
  ['a different parent of the former 111', row => row.inclusion.previous = hash('other 110')],
  ['an unchanged ledger', (row, pending) => row.utxoHash = pending.utxoHash],
  ['a reused replacement block', (row, pending) => row.tip = pending.previous],
  ['a different signed transaction', row => row.signedDigest = hash('different signed transaction')],
  ['an extra transaction', row => row.tipTransactions++],
  ['a stale chain work total', (row, pending) => row.chainwork = pending.chainwork],
  ['an unverified receipt', row => row.verified = false],
  ['a pending output', row => row.pending = 1],
  ['a boolean confirmation count', row => row.confirmations = true],
  ['another fee', row => row.feeSats *= 2],
]) {
  test(`agreement on 113 cannot authorize reconfirmation with ${reason}`, t => {
    const trial = fixture(t);
    for (const row of trial.confirmed) change(row, trial.pending[0]);
    run(trial, { reads: 3 });
  });
}

for (const [reason, change] of [
  ['a duplicate debit', row => row.debit.sends++],
  ['a repeated fee', row => row.debit.feeSats *= 2],
  ['a different payment', row => row.debit.txid = hash('another payment')],
  ['an incorrect amount', row => row.debit.debitSats++],
  ['the old debit block', row => row.debit.blockHash = row.inclusion.hash],
  ['missing change', row => row.debit.changeSats = 0],
  ['no wallet history', row => delete row.debit],
  ['an unlocked wallet', row => row.walletLocked = false],
  ['a conflicting ledger', row => row.utxoHash = hash('other ledger')],
]) {
  test(`wallet C cannot acknowledge 113 or reuse its receipt with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.confirmed[1]);
    run(trial);
    writeFileSync(trial.path, trial.after);
    run(trial);
  });
}

test('wallet A must report the spendable return and the same active 113 as B', t => {
  const trial = fixture(t, 'c');
  const wallet = trial.confirmed[1];
  trial.confirmed[1] = { ...wallet, spendableSats: wallet.spendableSats - 250_000_000 };
  run(trial);
  trial.confirmed[1] = { ...wallet, pendingSats: 250_000_000 };
  run(trial);
  trial.confirmed[1] = { ...wallet, tip: hash('competing tip') };
  run(trial);
});

test('reconfirmation cannot merge observations from changed or duplicate VM identities', t => {
  const trial = fixture(t, 'c', 'vm');
  const [miner, wallet] = trial.confirmed;
  trial.confirmed[1] = { ...wallet, boot: miner.boot };
  run(trial);
  trial.confirmed[1] = { ...wallet, boot: randomUUID() };
  run(trial);
  trial.confirmed[1] = { ...wallet, channels: [] };
  run(trial);
  trial.confirmed[1] = wallet;
  miner.boot = randomUUID();
  run(trial);
});

test('a saved 113 needs fresh matching reads even if the two peers now agree on another block', t => {
  const trial = fixture(t, 'c');
  run(trial, { outcome: 'replaced' });
  run(trial, { rows: trial.pending, reads: 1 });
  for (const row of trial.confirmed) row.tip = hash('competing 113');
  run(trial, { reads: 1 });
});

test('a truncated or duplicate response cannot authorize replacement of 111', t => {
  const trial = fixture(t);
  const [miner, wallet] = trial.confirmed;
  const prefix = encode([...trial.pending, miner]);
  for (const suffix of ['', line(wallet).trimEnd(), line(wallet).replace('{', '{"height":113,')]) {
    run(trial, { input: prefix + suffix });
  }
});

test('reconfirmation reads only canonical private receipts at 111 or 113', t => {
  const trial = fixture(t);
  const { path, before, after } = trial;
  for (const bad of [before.trimEnd(), before.replace('"height":111', '"height":109'), after.replace('{', '{"version":1,')]) {
    writeFileSync(path, bad);
    run(trial, { reads: 0 });
  }
  writeFileSync(path, before);
  chmodSync(path, 0o644);
  run(trial, { reads: 0 });
  chmodSync(path, 0o600);
  linkSync(path, path + '.other');
  run(trial, { reads: 0 });
});

// Probe the real directory lock through a separate descriptor in the
// disposable worker. Inject failures on either side of the atomic rename.
const instrument = String.raw`
import builtins, fcntl, json, os, pathlib, runpy, stat, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
probe = os.open('.', os.O_DIRECTORY | os.O_RDONLY)
lock, sync, emit = fcntl.flock, os.fsync, builtins.print
calls = []
def locked():
    try:
        lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    raise AssertionError('publication lock missing')
def acquire(fd, flags):
    if fault == 'swap':
        new = path.with_suffix('.new')
        new.write_bytes(path.read_bytes())
        new.chmod(0o600)
        new.replace(path)
    lock(fd, flags)
def inspect_sync(fd):
    locked()
    calls.append('directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
    if fault == calls[-1]:
        raise OSError('sync failed')
    sync(fd)
def inspect_output(message, **kwargs):
    reply = json.loads(message)
    if 'result' in reply:
        locked()
        expected = {'displaced': [], 'replaced': ['file', 'directory'], 'reused': ['directory']}
        assert calls == expected[reply.get('outcome', reply['result'])]
    emit(message, **kwargs)
if fault == 'busy':
    lock(probe, fcntl.LOCK_SH)
fcntl.flock, os.fsync, builtins.print = acquire, inspect_sync, inspect_output
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('reconfirmation replies under lock only after the required syncs', t => {
  const trial = fixture(t);
  run(trial, { outcome: 'displaced', rows: [...trial.pending, ...trial.pending], fault: 'observe' });
  run(trial, { outcome: 'replaced', fault: 'observe' });
  run(trial, { outcome: 'reused', fault: 'observe' });
});

for (const fault of ['busy', 'swap', 'file', 'directory']) {
  test(`a failed confirmation write at 113 never acknowledges and allows a safe retry (${fault})`, t => {
    const trial = fixture(t);
    run(trial, { fault });
    run(trial, { outcome: fault === 'directory' ? 'reused' : 'replaced' });
    if (fault !== 'file') run(trial, { fault });
    run(trial, { outcome: 'reused' });
  });
}
