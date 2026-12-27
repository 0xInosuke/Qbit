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

const worker = fileURLToPath(new URL('../lab/payment_late.py', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const line = row => JSON.stringify(row) + '\n';
const encode = rows => rows.map(line).join('');
const exitCodes = { replaced: 0, reused: 0, displaced: 77, 'lost-reply': 73 };

function fixture(t, fork = 'a', topology = 'proc', kind = 'fork') {
  const url = new URL(`../evidence/v0.12-dev.35/${kind}-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = controller.before;
  const receipt = ({ height, tip }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = receipt(events[99]);
  assert.equal(digest(before), controller.renewal.journalSha256);
  const pending = events.slice(112, 114);
  const online = fork === 'a' ? 'C' : 'A';
  assert.deepEqual(pending.map(row => row.id), ['B', online]);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-late-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipt.json');
  writeFileSync(path, before, { flag: 'wx', mode: 0o600 });
  const trial = { dir, path, online, pending, before };
  if (kind === 'control') return { ...trial, rows: events.slice(117, 121) };
  const rows = events.slice(121, 125);
  const retry = events.slice(125, 127);
  assert.deepEqual(rows, [...retry, ...retry]);
  const after = receipt(events[117]);
  assert.equal(digest(after), controller.reconfirmation.first.journalSha256);
  return { ...trial, after, rows, retry };
}

function snapshot(path) {
  const { dev, ino, mtimeNs, ctimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { dev, ino, mtimeNs, ctimeNs, mode, nlink, bytes: readFileSync(path, 'utf8') };
}

// Each invocation is a new process. Match the entire protocol to detect
// extra lookups, a resubmission or a reply before the final observation.
function check(trial, { outcome, rows, input, reads, fault } = {}) {
  const { dir, path, online, after } = trial;
  const original = snapshot(path);
  const files = readdirSync(dir);
  rows ??= original.bytes === after ? trial.retry : trial.rows;
  reads ??= rows.length;
  const args = ['-I', '-B', worker, online, path];
  if (fault) args.splice(2, 0, '-c', probe, fault);
  const result = spawnSync('python3', args, {
    input: input ?? encode(rows), encoding: 'utf8', cwd: dir, env: {}, timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  const exit = exitCodes[outcome ?? fault] ?? 1;
  assert.equal(result.status, exit, result.stderr);
  assert.equal(result.stderr, exit === 1 ? 'Late recovery stopped.\n' : '');
  const expected = reads ? [{ mode: 'recover-late', journalSha256: digest(original.bytes) }] : [];
  for (const node of ['B', online, 'B', online].slice(0, reads)) expected.push({ node, command: 'lookup-return' });
  if (outcome === 'displaced') expected.push({ result: 'displaced', height: 112, pending: true, exit: 77 });
  else if (outcome) expected.push({
    result: 'confirmed', outcome, height: 113, journalSha256: digest(after), directorySynced: true,
  });
  const lines = result.stdout.split('\n');
  assert.equal(lines.pop(), '');
  assert.deepEqual(lines.map(row => JSON.parse(row)), expected);
  const current = snapshot(path);
  assert.deepEqual(readdirSync(dir), files);
  const afterRename = fault === 'lost-reply' || fault === 'directory';
  const published = outcome === 'replaced' || (afterRename && original.bytes !== after);
  if (published || fault === 'swap') {
    assert.notEqual(current.ino, original.ino);
    assert.equal(current.mode & 0o777n, 0o600n);
    assert.equal(current.nlink, 1n);
    assert.equal(current.bytes, published ? after : original.bytes);
  } else {
    assert.deepEqual(current, original);
  }
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`late recovery sees 113 twice before replacing 111 once (${topology} fork ${fork})`, t => {
      const trial = fixture(t, fork, topology);
      check(trial, { outcome: 'replaced' });
      check(trial, { outcome: 'reused' });
      check(trial, { outcome: 'reused' });
    });
  }
  test(`late recovery leaves the displaced receipt untouched while pending (fork ${fork})`, t => {
    const trial = fixture(t, fork, 'proc', 'control');
    check(trial, { outcome: 'displaced' });
    check(trial, { outcome: 'displaced' });
  });
}

test('late recovery stops if confirmation arrives or disappears between reads', t => {
  const trial = fixture(t);
  const { pending, retry } = trial;
  check(trial, { rows: [...pending, ...retry] });
  check(trial, { rows: [...retry, ...pending] });
  check(trial, { rows: [pending[0], retry[1]] });
  check(trial, { rows: [...retry, retry[0], pending[1]] });
  check(trial, { outcome: 'replaced' });
  check(trial, { rows: pending, reads: 1 });
});

test('losing either peer before the final reply leaves 111 recoverable', t => {
  const trial = fixture(t);
  for (let count = 0; count < 4; count++) {
    check(trial, { input: encode(trial.rows.slice(0, count)), reads: count + 1 });
  }
  const input = encode(trial.rows);
  check(trial, { input: input.trimEnd() });
  check(trial, { input: input.replace('"height":113', '"height":113,"height":113'), reads: 1 });
  check(trial, { outcome: 'replaced' });
});

for (const [reason, change] of [
  ['a different active block', row => row.tip = digest('other tip')],
  ['a different parent', row => row.previous = digest('other 112')],
  ['a changed ledger', row => row.utxoHash = digest('other coins')],
  ['a changed fork history', row => row.branch.block106 = digest('other ancestor')],
  ['a different parent of the displaced block', row => row.inclusion.previous = digest('other 110')],
]) {
  test(`late recovery rejects a second agreeing pair with ${reason}`, t => {
    const trial = fixture(t, 'c');
    trial.rows.slice(2).forEach(change);
    check(trial);
  });
}

for (const [reason, change] of [
  ['a different block at 111', row => row.inclusion.hash = digest('other orphan')],
  ['an active former block', row => row.inclusion.active = true],
  ['a changed payment', row => row.txid = digest('other payment')],
  ['different signed bytes', row => row.signedDigest = digest('other signature')],
  ['an extra transaction', row => row.tipTransactions++],
  ['a boolean confirmation count', row => row.confirmations = true],
  ['an unverified ledger', row => row.verified = false],
  ['a duplicate fee', row => row.feeSats *= 2],
]) {
  test(`late recovery cannot publish 113 with ${reason}`, t => {
    const trial = fixture(t);
    trial.rows.forEach(change);
    check(trial, { reads: 1 });
  });
}

for (const [reason, change] of [
  ['a second debit', row => row.debit.sends++],
  ['a second fee', row => row.debit.feeSats *= 2],
  ['a different amount', row => row.debit.debitSats++],
  ['missing change', row => row.debit.changeSats = 0],
  ['the displaced debit block', row => row.debit.blockHash = row.inclusion.hash],
  ['an unlocked wallet', row => row.walletLocked = false],
  ['a conflicting ledger', row => row.utxoHash = digest('forked ledger')],
]) {
  test(`wallet C blocks late publication and reuse with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.rows[3]);
    check(trial);
    writeFileSync(trial.path, trial.after);
    change(trial.retry[1]);
    check(trial);
  });
}

test('a saved receipt requires a fresh exact match even if both peers name a new tip', t => {
  const trial = fixture(t, 'c');
  check(trial, { outcome: 'replaced' });
  const [miner, wallet] = trial.retry;
  check(trial, { rows: [miner, { ...wallet, spendableSats: wallet.spendableSats - 250_000_000 }] });
  for (const row of trial.retry) row.tip = digest('competing block');
  check(trial, { reads: 1 });
});

test('both peer identities and isolated channels must survive two consecutive reads', t => {
  const trial = fixture(t, 'c', 'vm');
  for (const index of [2, 3]) {
    const rows = structuredClone(trial.rows);
    rows[index].boot = randomUUID();
    check(trial, { rows });
  }
  trial.rows[3].boot = trial.rows[2].boot;
  check(trial);
  trial.rows[1].channels = [];
  check(trial, { reads: 2 });
});

test('late recovery refuses malformed, exposed and linked files before any peer lookup', t => {
  const trial = fixture(t);
  const { path, before } = trial;
  const invalid = [before.trimEnd(), before.replace('"height":111', '"height":110'), before.replace('{', '{"version":1,')];
  for (const bytes of invalid) {
    writeFileSync(path, bytes);
    check(trial, { reads: 0 });
  }
  writeFileSync(path, before);
  chmodSync(path, 0o644);
  check(trial, { reads: 0 });
  chmodSync(path, 0o600);
  linkSync(path, path + '.link');
  check(trial, { reads: 0 });
});

// Probe the real advisory lock on an independent descriptor. Interrupt
// publication on both sides of the rename in a disposable child only.
const probe = String.raw`
import builtins, fcntl, json, os, pathlib, runpy, stat, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
other = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
sync, emit = os.fsync, builtins.print
calls = []
def locked():
    try:
        fcntl.flock(other, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return
    raise AssertionError('missing directory lock')
def inspect_sync(fd):
    locked()
    calls.append('directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
    if fault == calls[-1]:
        raise OSError('sync interrupted')
    sync(fd)
    if fault == 'lost-reply' and calls[-1] == 'directory':
        os._exit(73)
def inspect_output(message, **kwargs):
    row = json.loads(message)
    if fault == 'swap' and 'mode' in row:
        new = path.with_suffix('.new')
        new.write_bytes(path.read_bytes())
        new.chmod(0o600)
        new.replace(path)
    if 'result' in row:
        locked()
        required = {'displaced': [], 'replaced': ['file', 'directory'], 'reused': ['directory']}
        assert calls == required[row.get('outcome', row['result'])]
    emit(message, **kwargs)
if fault == 'busy':
    fcntl.flock(other, fcntl.LOCK_SH)
os.fsync, builtins.print = inspect_sync, inspect_output
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('late recovery replies under lock after all required syncs', t => {
  const trial = fixture(t);
  check(trial, { rows: [...trial.pending, ...trial.pending], outcome: 'displaced', fault: 'observe' });
  check(trial, { outcome: 'replaced', fault: 'observe' });
  check(trial, { outcome: 'reused', fault: 'observe' });
});

test('losing the late reply after directory sync allows only verified reuse', t => {
  const trial = fixture(t);
  check(trial, { fault: 'lost-reply' });
  check(trial, { input: encode(trial.retry.slice(0, 1)) });
  check(trial, { outcome: 'reused', fault: 'observe' });
});

for (const fault of ['busy', 'swap', 'file', 'directory']) {
  test(`failed late publication remains recoverable without a false acknowledgment (${fault})`, t => {
    const trial = fixture(t);
    check(trial, { fault });
    check(trial, { outcome: fault === 'directory' ? 'reused' : 'replaced' });
    if (fault !== 'file') check(trial, { fault });
    check(trial, { outcome: 'reused' });
  });
}
