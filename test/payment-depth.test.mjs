import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_depth.py', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const line = value => JSON.stringify(value) + '\n';

// Extend archived 113 observations with deterministic empty blocks for
// unit tests. The private network trials supply separate live observations.
function extend(row, height) {
  const confirmations = height - 112;
  const descendants = Array.from({ length: confirmations - 1 }, (_, i) => hash(`block ${114 + i}`));
  const activeInclusion = { height: 113, hash: row.tip, previous: row.previous, active: true };
  return {
    ...structuredClone(row), event: `return-depth-${height}`, height, confirmations, descendants, activeInclusion,
    tip: descendants.at(-1), previous: descendants.at(-2) ?? row.tip, tipTransactions: 1,
    chainwork: (2 * (height + 1)).toString(16).padStart(64, '0'), utxoHash: hash(`state ${height}`),
    ...(row.id !== 'B' && { walletConfirmations: confirmations }),
    ...(row.id === 'C' && { debit: { ...row.debit, confirmations } }),
  };
}

function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.35/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = controller.before;
  const receipt = ({ height, tip }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = receipt(events[99]);
  const after = receipt(events[117]);
  assert.equal(hash(before), controller.renewal.journalSha256);
  assert.equal(hash(after), controller.reconfirmation.first.journalSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-depth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipt.json');
  writeFileSync(path, before, { flag: 'wx', mode: 0o600 });
  const pair = height => events.slice(121, 123).map(row => extend(row, height));
  const pending = events.slice(112, 114);
  const online = fork === 'a' ? 'C' : 'A';
  return { dir, path, online, after, pair, pending };
}

// Capture every request. Even a failed attempt must not send a payment,
// acknowledge an invalid receipt, or leave a staged file in the directory.
function run(trial, rows, outcome, fault) {
  const { dir, path, online, after } = trial;
  const bytes = readFileSync(path, 'utf8');
  const start = lstatSync(path, { bigint: true });
  const args = ['-I', '-B', worker, online, path];
  if (fault) args.splice(2, 0, '-c', probe, fault);
  const result = spawnSync('python3', args, {
    input: rows.map(line).join(''), encoding: 'utf8', cwd: dir, env: {}, timeout: 10000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  const status = { displaced: 77, replaced: 0, reused: 0, interrupted: 73 }[outcome] ?? 1;
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stderr, status === 1 ? 'Depth recovery stopped.\n' : '');
  const expected = [{ mode: 'recover-depth', journalSha256: hash(bytes) }];
  for (const node of ['B', online, 'B', online].slice(0, rows.length)) {
    expected.push({ node, command: 'lookup-return' });
  }
  if (status === 77) expected.push({ result: 'displaced', height: 112, pending: true, exit: 77 });
  if (status === 0) expected.push({
    result: 'confirmed', outcome, height: 113, journalSha256: hash(after), directorySynced: true,
  });
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(row => JSON.parse(row)), expected);
  const end = lstatSync(path, { bigint: true });
  const published = outcome === 'replaced' || outcome === 'interrupted';
  assert.deepEqual(readdirSync(dir), ['receipt.json']);
  assert.equal(readFileSync(path, 'utf8'), published ? after : bytes);
  assert.equal(end.mode & 0o777n, 0o600n);
  if (published || fault === 'swap') assert.notEqual(end.ino, start.ino);
  else for (const key of ['ino', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(end[key], start[key]);
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`the receipt keeps block 113 through four confirmations (${topology} fork ${fork})`, t => {
      const trial = fixture(t, fork, topology);
      const { pair, pending } = trial;
      run(trial, [...pending, ...pending], 'displaced');
      run(trial, [...pair(114), ...pair(114)], 'replaced');
      run(trial, pair(115), 'reused');
      run(trial, pair(116), 'reused');
      run(trial, [pending[0]]);
    });
  }
}

for (const [reason, change] of [
  ['the wrong former block', row => row.inclusion.hash = hash('another 111')],
  ['an inactive payment block', row => row.activeInclusion.active = false],
  ['the tip as payment block', row => row.activeInclusion.hash = row.tip],
  ['the old block as parent', row => row.activeInclusion.previous = row.inclusion.hash],
  ['the wrong inclusion height', row => row.activeInclusion.height++],
  ['an omitted descendant', row => row.descendants.shift()],
  ['a repeated descendant', row => row.descendants[0] = row.tip],
  ['a detached tip', row => row.tip = hash('detached block')],
  ['a skipped parent', row => row.previous = row.activeInclusion.hash],
  ['a nonempty child block', row => row.tipTransactions++],
  ['the wrong confirmation count', row => row.confirmations--],
  ['chainwork from 113', row => row.chainwork = 'e4'.padStart(64, '0')],
  ['different signed bytes', row => row.signedDigest = hash('another payment')],
  ['a height outside the trial', row => row.height = 117],
]) {
  test(`depth recovery rejects ${reason} before requesting a wallet view`, t => {
    const trial = fixture(t);
    const [miner] = trial.pair(115);
    change(miner);
    run(trial, [miner]);
  });
}

for (const [reason, change] of [
  ['a debit naming the tip', row => row.debit.blockHash = row.tip],
  ['a stale debit count', row => row.debit.confirmations--],
  ['a stale wallet count', row => row.walletConfirmations--],
  ['a second fee', row => row.debit.feeSats *= 2],
  ['a second debit', row => row.debit.sends++],
  ['a different ledger', row => row.utxoHash = hash('different ledger')],
]) {
  test(`wallet C prevents publication and reuse with ${reason}`, t => {
    const trial = fixture(t);
    const publish = [...trial.pair(115), ...trial.pair(115)];
    const retry = trial.pair(116);
    change(publish.at(-1));
    change(retry.at(-1));
    run(trial, publish);
    writeFileSync(trial.path, trial.after);
    run(trial, retry);
  });
}

test('the two pairs must agree on the entire branch, depth and guest identities', t => {
  const trial = fixture(t, 'c', 'vm');
  const { pair, pending } = trial;
  run(trial, [...pending, ...pair(115)]);
  run(trial, [...pair(114), ...pair(115)]);
  run(trial, [pair(115)[0], pair(116)[1]]);
  const changed = pair(116);
  changed[0].boot = randomUUID();
  run(trial, [...pair(116), ...changed]);
  const branch = pair(116);
  for (const row of branch) row.descendants[0] = hash('other block at 114');
  run(trial, [...pair(116), ...branch]);
});

test('a competing inclusion at the same height cannot replace an acknowledged receipt', t => {
  const trial = fixture(t, 'c');
  run(trial, [...trial.pair(115), ...trial.pair(115)], 'replaced');
  const [miner] = trial.pair(116);
  miner.activeInclusion.hash = hash('new 113');
  run(trial, [miner]);
  run(trial, trial.pair(116), 'reused');
});

// Faults apply only to the child interpreter and its private directory.
const probe = String.raw`
import fcntl, os, pathlib, runpy, stat, sys
fault = sys.argv.pop(1)
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
lock, sync = fcntl.flock, os.fsync
def before_lock(fd, flags):
    if fault == 'swap':
        new = path.with_suffix('.new')
        new.write_bytes(path.read_bytes())
        new.chmod(0o600)
        new.replace(path)
    if fault == 'busy':
        lock(os.open('.', os.O_RDONLY | os.O_DIRECTORY), fcntl.LOCK_SH)
    lock(fd, flags)
def after_sync(fd):
    sync(fd)
    if fault == 'interrupt' and stat.S_ISDIR(os.fstat(fd).st_mode):
        os._exit(73)
fcntl.flock, os.fsync = before_lock, after_sync
runpy.run_path(sys.argv[0], run_name='__main__')
`;

test('a racing writer blocks publication and a lost reply permits reuse at a later tip', t => {
  const trial = fixture(t);
  const rows = [...trial.pair(115), ...trial.pair(115)];
  run(trial, rows, undefined, 'busy');
  run(trial, rows, undefined, 'swap');
  run(trial, rows, 'interrupted', 'interrupt');
  run(trial, trial.pair(116), undefined, 'busy');
  run(trial, trial.pair(116), 'reused');
});
