import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_renew.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const line = row => JSON.stringify(row) + '\n';
const lookup = node => ({ node, command: 'lookup-return' });

// Replay the two independent pairs of observations from the miner restart
// experiment. Only the original 109 journal is available to the first reader.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.30/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = events[73];
  const journal = ({ height, tip }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = journal(events[73]);
  const after = journal(events[99]);
  assert.equal(hash(before), controller.settlement.journalSha256);
  const online = events[83].id;
  const pending = [events[95], events[online === 'A' ? 94 : 96]];
  const confirmed = [events[99], events[online === 'A' ? 98 : 100]];
  const dir = mkdtempSync(join(tmpdir(), 'qbit-renew-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, before, { mode: 0o600, flag: 'wx' });
  return { dir, path, before, after, online, pending, confirmed };
}

function run(trial, { outcome, reads, input, fault, swapped = false, published = false } = {}) {
  const { dir, path, after, online, pending, confirmed } = trial;
  const original = lstatSync(path, { bigint: true });
  const bytes = readFileSync(path, 'utf8');
  const replies = bytes === after ? confirmed : [...pending, ...confirmed];
  const args = ['-I', '-B', worker, online, path];
  if (fault) args.splice(2, 0, '-c', instrument, fault);
  const result = spawnSync('python3', args, {
    cwd: dir, env: {}, input: input ?? replies.map(line).join(''), encoding: 'utf8',
    timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, outcome ? 0 : 1, result.stderr);
  assert.equal(result.stderr, outcome ? '' : 'Payment renewal stopped.\n');
  const requests = ['B', online, 'B', online].slice(0, reads ?? replies.length).map(lookup);
  const expected = requests.length ? [{ mode: 'renew', journalSha256: hash(bytes) }, ...requests] : [];
  if (outcome) expected.push({
    result: 'confirmed', outcome, height: 111, journalSha256: hash(after), directorySynced: true,
  });
  assert.deepEqual(result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row)), expected);

  const changed = published || outcome === 'replaced';
  assert.deepEqual(readdirSync(dir), ['intent.json']);
  assert.equal(readFileSync(path, 'utf8'), changed ? after : bytes);
  const current = lstatSync(path, { bigint: true });
  assert.ok(current.isFile() && current.nlink === 1n && (current.mode & 0o777n) === 0o600n);
  if (changed || swapped) assert.notEqual(current.ino, original.ino);
  else for (const key of ['dev', 'ino', 'ctimeNs', 'mtimeNs']) assert.equal(current[key], original[key]);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`renewal replaces 109 once and rechecks 111 on every retry (${topology} fork ${fork})`, t => {
      const trial = fixture(t, fork, topology);
      run(trial, { outcome: 'replaced' });
      run(trial, { outcome: 'reused' });
      run(trial, { outcome: 'reused' });
    });
  }
}

for (const [reason, change] of [
  ['the former 109 still active', row => row.inclusion.active = true],
  ['a different displaced payment', row => row.txid = hash('other payment')],
  ['a different signed transaction', row => row.signedDigest = hash('other bytes')],
  ['a different saved 109', row => row.inclusion.hash = hash('other inclusion')],
  ['a missing pool entry', row => row.pending = 0],
]) {
  test(`renewal rejects a pending report with ${reason}`, t => {
    const trial = fixture(t);
    trial.pending.forEach(change);
    run(trial, { reads: 1 });
  });
}

for (const [reason, change] of [
  ['a different wallet tip', row => row.tip = hash('other tip')],
  ['a different UTXO digest', row => row.utxoHash = hash('other ledger')],
  ['a missing pending output', row => row.pendingSats = 0],
  ['a shared guest boot', (row, miner) => row.boot = miner.boot],
]) {
  test(`renewal stops before confirmation on a pending wallet report with ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial.pending[1], trial.pending[0]);
    run(trial, { reads: 2 });
  });
}

// Even unanimous replies must describe the child of the pending tip.
for (const [reason, change] of [
  ['a skipped parent', row => row.previous = hash('another parent')],
  ['a changed ancestor', row => row.branch.block105 = hash('another branch')],
  ['a changed displaced block', row => row.inclusion.hash = hash('another 109')],
  ['a changed parent of 109', row => row.inclusion.previous = hash('another 108')],
  ['a changed replacement at 107', row => row.block107 = hash('another 107')],
  ['a changed orphan at 107', row => row.orphan107 = hash('another orphan')],
  ['an unchanged UTXO set', (row, pending) => row.utxoHash = pending.utxoHash],
  ['the previous replacement reused as the tip', (row, pending) => row.tip = pending.previous],
  ['a different transaction', row => row.txid = hash('other transaction')],
  ['a changed signature digest', row => row.signedDigest = hash('other signed bytes')],
  ['another fee', row => row.feeSats *= 2],
  ['a second payment in the tip', row => row.tipTransactions++],
  ['an unverified ledger', row => row.verified = false],
  ['a boolean confirmation count', row => row.confirmations = true],
  ['the old chain work', (row, pending) => row.chainwork = pending.chainwork],
  ['a pending payment', row => row.pending = 1],
]) {
  test(`renewal rejects matching confirmation reports with ${reason}`, t => {
    const trial = fixture(t, 'c');
    for (const row of trial.confirmed) change(row, trial.pending[0]);
    run(trial, { reads: 3 });
  });
}

for (const [reason, change] of [
  ['a second debit', row => row.debit.sends++],
  ['a second fee', row => row.debit.feeSats *= 2],
  ['another return', row => row.debit.txid = hash('other debit')],
  ['an incorrect debit amount', row => row.debit.debitSats++],
  ['incorrect change', row => row.debit.changeSats--],
  ['a stale debit inclusion', row => row.debit.blockHash = row.inclusion.hash],
  ['a missing debit record', row => delete row.debit],
  ['an unlocked wallet', row => row.walletLocked = false],
  ['a wallet without a live tunnel', row => row.channels = []],
  ['a conflicting UTXO digest', row => row.utxoHash = hash('other coins')],
  ['a second spendable credit', row => row.spendableSats += 250_000_000],
]) {
  test(`neither renewal nor reuse accepts ${reason} from C`, t => {
    const trial = fixture(t, 'a', 'vm');
    const valid = structuredClone(trial.confirmed[1]);
    change(trial.confirmed[1]);
    run(trial);
    writeFileSync(trial.path, trial.after);
    run(trial);
    trial.confirmed[1] = valid;
    run(trial, { outcome: 'reused' });
  });
}

test('a restarted guest cannot substitute a new view between the two pairs of reads', t => {
  const trial = fixture(t, 'c', 'vm');
  const [miner, wallet] = trial.confirmed;
  const original = miner.boot;
  miner.boot = randomUUID();
  run(trial);
  miner.boot = original;
  wallet.boot = randomUUID();
  run(trial);
});

test('A must agree with the miner on the active block and report its restored balance', t => {
  const trial = fixture(t, 'c');
  const [, wallet] = trial.confirmed;
  trial.confirmed[1] = { ...wallet, tip: hash('other active 111') };
  run(trial);
  trial.confirmed[1] = { ...wallet, spendableSats: wallet.spendableSats - 250_000_000 };
  run(trial);
  trial.confirmed[1] = { ...wallet, pendingSats: 250_000_000 };
  run(trial);
});

test('reuse requires the exact 111 saved in the journal even if both peers agree on a new tip', t => {
  const trial = fixture(t, 'c');
  run(trial, { outcome: 'replaced' });
  for (const row of trial.confirmed) row.tip = hash('competing 111');
  run(trial, { reads: 1 });
});

test('a missing, partial or ambiguous wallet reply never permits a receipt', t => {
  const trial = fixture(t);
  const [miner, wallet] = trial.confirmed;
  const prefix = [...trial.pending, miner].map(line).join('');
  const reply = line(wallet);
  for (const tail of ['', reply.trimEnd(), reply.replace('{', '{"feeSats":2910,')]) {
    run(trial, { input: prefix + tail });
  }
});

test('renewal refuses malformed or unsupported journals before requesting peer data', t => {
  const trial = fixture(t);
  const { path, before, after } = trial;
  const unsupported = before.replace('"height":109', '"height":110');
  for (const bytes of [before.trimEnd(), unsupported, after.replace('{', '{"version":1,')]) {
    writeFileSync(path, bytes);
    run(trial, { reads: 0 });
  }
});

// Exercise real file locks and replacements. Faults happen in a disposable
// worker only. A directory sync failure leaves 111 visible but unacknowledged.
const instrument = String.raw`
import builtins, fcntl, json, os, pathlib, runpy, stat, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
original = os.fstat(os.open(path, os.O_RDONLY))
probe = os.open('.', os.O_DIRECTORY | os.O_RDONLY)
lock, sync, emit = fcntl.flock, os.fsync, builtins.print
calls = []
def swap():
    new = path.with_suffix('.new')
    new.write_bytes(path.read_bytes())
    new.chmod(0o600)
    new.replace(path)
def locked():
    try:
        lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    raise AssertionError('exclusive publication lock missing')
def acquire(fd, flags):
    if fault == 'before':
        swap()
    lock(fd, flags)
def inspect_sync(fd):
    locked()
    directory = stat.S_ISDIR(os.fstat(fd).st_mode)
    calls.append('directory' if directory else 'file')
    if fault == calls[-1]:
        raise OSError('sync failed')
    sync(fd)
    if directory and fault == 'after':
        swap()
def inspect_output(message, **kwargs):
    reply = json.loads(message)
    if 'result' in reply:
        locked()
        reused = reply['outcome'] == 'reused'
        assert calls == (['directory'] if reused else ['file', 'directory'])
        assert os.path.samestat(original, path.stat()) == reused
    emit(message, **kwargs)
if fault == 'busy':
    lock(probe, fcntl.LOCK_SH)
fcntl.flock, os.fsync, builtins.print = acquire, inspect_sync, inspect_output
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('the worker syncs before both the replacement receipt and the retry receipt under lock', t => {
  const trial = fixture(t);
  run(trial, { outcome: 'replaced', fault: 'observe' });
  run(trial, { outcome: 'reused', fault: 'observe' });
});

for (const fault of ['busy', 'before', 'file', 'directory', 'after']) {
  test(`a failed publication withholds the receipt and permits a safe retry (${fault})`, t => {
    const trial = fixture(t);
    const published = fault === 'directory' || fault === 'after';
    run(trial, { fault, published, swapped: fault === 'before' });
    run(trial, { outcome: published ? 'reused' : 'replaced' });
  });
}

for (const fault of ['busy', 'before', 'directory', 'after']) {
  test(`reusing the receipt requires the same synced journal under the directory lock (${fault})`, t => {
    const trial = fixture(t);
    run(trial, { outcome: 'replaced' });
    run(trial, { fault, swapped: fault === 'before' || fault === 'after' });
    run(trial, { outcome: 'reused' });
  });
}
