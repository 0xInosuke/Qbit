// Build alternative observations from the saved active-chain trials.
// The private lab exercises the real reorganization separately.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const reader = fileURLToPath(new URL('../lab/payment_advanced.py', import.meta.url));
const digest = data => createHash('sha256').update(data).digest('hex');
const line = row => JSON.stringify(row) + '\n';

function supersede(row) {
  const wallet = row.id === 'A'
    ? { spendableSats: 4_299_997_090, pendingSats: 250_000_000 }
    : { spendableSats: 0, pendingSats: 449_997_090 };
  return {
    ...row, event: 'superseded', pending: 1, confirmations: 0,
    previous: digest('replacement parent'), tip: digest('replacement tip'),
    utxoHash: digest('replacement coins'), replacementTransactions: 1,
    inclusion: { ...row.inclusion, active: false },
    ...(row.id === 'B' ? {} : { ...wallet, walletConfirmations: 0 }),
  };
}

function fixture(t, fork = 'a', topology = 'proc') {
  const report = new URL(`../evidence/v0.12-dev.25/fork-${fork}-${topology}.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(report));
  const [activeMiner, activeWallet] = events.slice(62, 64);
  const { txid, signedDigest, inclusion: { hash: blockHash } } = activeMiner;
  const journal = line({ blockHash, height: 107, signedDigest, state: 'confirmed', txid, version: 1 });
  const journalSha256 = digest(journal);
  assert.equal(journalSha256, controller.lostReply.journalSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-stale-receipt-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, journal, { flag: 'wx', mode: 0o600 });
  const requests = [
    { mode: 'recover-advanced', journalSha256 },
    { node: 'B', command: 'lookup-return' },
    { node: activeWallet.id, command: 'lookup-return' },
  ];
  return {
    dir, path, requests, activeMiner, activeWallet,
    miner: supersede(activeMiner), wallet: supersede(activeWallet),
  };
}

function snapshot({ dir, path }) {
  const { ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { ino, ctimeNs, mtimeNs, mode, nlink, bytes: readFileSync(path), files: readdirSync(dir) };
}

function check(trial, { displaced = false, reads = 2, setup, swapped = false, input } = {}) {
  const { path, dir, requests, activeWallet, miner, wallet } = trial;
  const before = snapshot(trial);
  const args = ['-I', '-B', reader, activeWallet.id, path];
  if (setup) args.splice(2, 0, '-c', `
import fcntl, os, pathlib, runpy, sys
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-1])
${setup}
runpy.run_path(sys.argv[0], run_name='__main__')
`);
  const result = spawnSync('python3', args, {
    cwd: dir, env: {}, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
    input: input ?? line(miner) + line(wallet),
  });
  assert.ifError(result.error);
  assert.equal(result.status, displaced ? 77 : 1, result.stderr);
  assert.equal(result.stderr, displaced ? '' : 'Advanced receipt recovery stopped.\n');
  const expected = requests.slice(0, 1 + reads);
  if (displaced) expected.push({ result: 'displaced', height: 108, pending: true, exit: 77 });
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(text => JSON.parse(text)), expected);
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
    test(`inactive receipt stays on disk with no second submission on ${topology} fork ${fork.toUpperCase()}`, t => {
      check(fixture(t, fork, topology), { displaced: true, setup: `
def forbidden(*args, **kwargs):
    os._exit(90)
os.replace = os.fsync = forbidden
` });
    });
  }
}

for (const [reason, mutate] of [
  ['an unexpected event', row => row.event = 'detached'],
  ['an active inclusion', row => row.inclusion.active = true],
  ['a numeric active flag', row => row.inclusion.active = 0],
  ['the wrong inclusion block', row => row.inclusion.hash = digest('other receipt')],
  ['an unrelated ancestor', row => row.inclusion.previous = row.branch.block105],
  ['the original payment block as the new parent', row => row.previous = row.inclusion.hash],
  ['a replacement equal to the new tip', row => row.previous = row.tip],
  ['a replacement equal to the common ancestor', row => row.previous = row.branch.block106],
  ['an empty parent hash', row => row.previous = '0'.repeat(64)],
  ['an extra transaction at 107', row => row.replacementTransactions++],
  ['an extra transaction at 108', row => row.tipTransactions++],
  ['a missing replacement count', row => delete row.replacementTransactions],
  ['a boolean transaction count', row => row.replacementTransactions = true],
  ['an empty pool', row => row.pending = 0],
  ['a boolean pending count', row => row.pending = true],
  ['a confirmed return', row => row.confirmations = 1],
  ['a different signed return', row => row.signedDigest = digest('other signature')],
  ['an unverified ledger', row => row.verified = false],
]) {
  test(`displacement requires complete evidence even when both peers report ${reason}`, t => {
    const trial = fixture(t);
    mutate(trial.miner);
    mutate(trial.wallet);
    check(trial, { reads: 1 });
  });
}

for (const [reason, mutate] of [
  ['an active miner and pending wallet', trial => trial.miner = trial.activeMiner],
  ['a pending miner and active wallet', trial => trial.wallet = trial.activeWallet],
  ['two different replacement blocks', trial => trial.wallet.previous = digest('other parent')],
  ['two different tips', trial => trial.wallet.tip = digest('other tip')],
  ['two different UTXO sets', trial => trial.wallet.utxoHash = digest('other coins')],
  ['an unlocked wallet', trial => trial.wallet.walletLocked = false],
  ['a confirmed wallet record', trial => trial.wallet.walletConfirmations++],
  ['the old balance', trial => trial.wallet.spendableSats = trial.activeWallet.spendableSats],
  ['an incorrect pending amount', trial => trial.wallet.pendingSats--],
  ['one guest reporting both roles', trial => trial.wallet.boot = trial.miner.boot],
  ['a missing wallet tunnel', trial => trial.wallet.channels = []],
  ['mixed process and VM records', trial => { delete trial.wallet.boot; delete trial.wallet.channels; }],
]) {
  test(`stale receipt recovery refuses ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    mutate(trial);
    check(trial);
  });
}

test('an incomplete or ambiguous lookup never establishes displacement', t => {
  const trial = fixture(t);
  for (const response of ['', line(trial.wallet).trimEnd(), line(trial.wallet).replace('{', '{"pending":0,')]) {
    check(trial, { input: line(trial.miner) + response });
  }
});

test('displacement still needs an exclusive lock after both lookups', t => {
  check(fixture(t), { setup: `
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
fcntl.flock(probe, fcntl.LOCK_SH)
` });
});

test('swapping an identical journal before the lock blocks the displacement reply', t => {
  check(fixture(t), { swapped: true, setup: `
lock = fcntl.flock
def swap(fd, flags):
    other = path.with_suffix('.new')
    other.write_bytes(path.read_bytes())
    other.chmod(0o600)
    other.replace(path)
    lock(fd, flags)
fcntl.flock = swap
` });
});
