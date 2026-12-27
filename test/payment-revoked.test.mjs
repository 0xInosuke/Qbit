import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_resume.py', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const line = row => JSON.stringify(row) + '\n';
const lookup = node => ({ node, command: 'lookup-return' });

// Replay the writer's last two reads at 109 and the reader's fresh
// observations at 110 against a disposable copy of the same journal.
function fixture(t, fork = 'a', topology = 'proc', version = 29) {
  const url = new URL(`../evidence/v0.12-dev.${version}/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const active = events.slice(73, 75);
  const [miner, wallet] = events.slice(82, 84);
  const { tip, txid, signedDigest } = active[0];
  const bytes = line({ blockHash: tip, height: 109, signedDigest, state: 'confirmed', txid, version: 1 });
  assert.equal(hash(bytes), controller.settlement.journalSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-revoked-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
  return { dir, path, bytes, miner, wallet, active, online: active[1].id, events };
}

function run(trial, { displaced = false, reads = 2, setup = '', swapped = false } = {}) {
  const { dir, path, bytes, miner, wallet, online } = trial;
  const args = ['-I', '-B', worker, online, path, 'recover'];
  if (setup) args.splice(2, 0, '-c', setup);
  const before = lstatSync(path, { bigint: true });
  const result = spawnSync('python3', args, {
    cwd: dir, env: {}, encoding: 'utf8', input: line(miner) + line(wallet), timeout: 10_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  assert.equal(result.status, displaced ? 77 : 1, result.stderr);
  assert.equal(result.stderr, displaced ? '' : 'Payment resumption stopped.\n');
  const messages = [{ mode: 'resume', journalSha256: hash(bytes) }, ...[lookup('B'), lookup(online)].slice(0, reads)];
  if (displaced) messages.push({ result: 'displaced', height: 110, pending: true, exit: 77 });
  assert.ok(result.stdout.endsWith('\n'));
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(row => JSON.parse(row)), messages);
  const after = lstatSync(path, { bigint: true });
  if (swapped) assert.notEqual(after.ino, before.ino);
  else for (const key of ['dev', 'ino', 'ctimeNs', 'mtimeNs', 'mode', 'nlink']) assert.equal(after[key], before[key]);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  assert.deepEqual(readdirSync(dir), ['intent.json']);
}

for (const fork of ['a', 'c']) {
  test(`recovery retries safely after the peers disagree about fork ${fork}`, t => {
    const trial = fixture(t, fork);
    run({ ...trial, miner: trial.active[0] });
    run({ ...trial, wallet: trial.active[1] });
    run(trial, { displaced: true });
  });

  for (const topology of ['proc', 'vm']) {
    test(`an inactive 109 stays unacknowledged on repeated recovery with ${topology} fork ${fork}`, t => {
      const trial = fixture(t, fork, topology);
      run(trial, { displaced: true });
      run(trial, { displaced: true });
    });

    test(`the 109 reader cannot reissue a receipt during pool recovery with ${topology} fork ${fork}`, t => {
      const trial = fixture(t, fork, topology, 30);
      const { events, online } = trial;
      // A restart, one link's empty read and the subsequent wire receipt
      // each lack a complete view of the two peers and the active chain.
      for (const miner of events.slice(87, 92).filter(row => row.id === 'B')) {
        run({ ...trial, miner }, { reads: 1 });
      }
      const miner = events[95];
      const wallet = events[online === 'A' ? 94 : 96];
      run({ ...trial, miner, wallet }, { displaced: true });

      // B can mine between reads. Even unanimous confirmation at 111
      // cannot authorize a receipt for the old block at 109.
      const confirmed = events[online === 'A' ? 98 : 100];
      run({ ...trial, miner, wallet: confirmed });
      run({ ...trial, miner: events[99], wallet: confirmed }, { reads: 1 });
    });
  }
}

for (const [reason, change] of [
  ['a superseded read at 108', row => row.event = 'superseded'],
  ['a different signed return', row => row.signedDigest = hash('different bytes')],
  ['a different payment', row => row.txid = hash('other transaction')],
  ['another saved block', row => row.inclusion.hash = hash('other inclusion')],
  ['an active 109', row => row.inclusion.active = true],
  ['a numeric active flag', row => row.inclusion.active = 0],
  ['the wrong inclusion height', row => row.inclusion.height = 107],
  ['insufficient chain work', row => row.chainwork = 'dc'.padStart(64, '0')],
  ['a second debit fee', row => row.feeSats *= 2],
  ['a payment in the replacement', row => row.replacementTransactions++],
  ['a payment in the tip', row => row.tipTransactions++],
  ['an extra pending transaction', row => row.pending++],
  ['a boolean pool size', row => row.pending = true],
  ['a missing UTXO digest', row => delete row.utxoHash],
  ['an unverified ledger', row => row.verified = false],
  ['a repeated 107', row => row.orphan107 = row.block107],
  ['a recycled 108', row => row.inclusion.previous = row.block107],
  ['a recycled 109', row => row.previous = row.inclusion.hash],
  ['a zero ancestor', row => row.branch.orphan = '0'.repeat(64)],
  ['a repeated tip', row => row.tip = row.previous],
  ['a spurious receipt', row => row.acknowledged = true],
]) {
  test(`revocation rejects matching reports with ${reason}`, t => {
    const trial = fixture(t);
    change(trial.miner);
    change(trial.wallet);
    run(trial, { reads: 1 });
  });
}

for (const [reason, change] of [
  ['only the wallet saw the fork', trial => trial.miner = trial.active[0]],
  ['only B saw the fork', trial => trial.wallet = trial.active[1]],
  ['the active 107 differs', ({ wallet }) => wallet.block107 = hash('other107')],
  ['the former 107 differs', ({ wallet }) => wallet.orphan107 = hash('orphan107')],
  ['the parent at 108 differs', ({ wallet }) => wallet.inclusion.previous = hash('other108')],
  ['the replacement at 109 differs', ({ wallet }) => wallet.previous = hash('other109')],
  ['the tip differs', ({ wallet }) => wallet.tip = hash('other110')],
  ['the UTXO sets differ', ({ wallet }) => wallet.utxoHash = hash('other coins')],
  ['the wallet is unlocked', ({ wallet }) => wallet.walletLocked = false],
  ['the wallet still reports a confirmation', ({ wallet }) => wallet.walletConfirmations++],
  ['the wallet still credits the payment', ({ wallet }) => wallet.spendableSats += wallet.pendingSats],
  ['the wallet lost the pending output', ({ wallet }) => wallet.pendingSats = 0],
  ['the peers share a boot', ({ wallet, miner }) => wallet.boot = miner.boot],
  ['the channel is absent', ({ wallet }) => wallet.channels = []],
]) {
  test(`recovery withholds a decision when ${reason}`, t => {
    const trial = fixture(t, 'c', 'vm');
    change(trial);
    run(trial);
  });
}

for (const action of ['locked', 'busy', 'swapped']) {
  test(`the displaced result requires the original journal under lock without a sync (${action})`, t => {
    const trial = fixture(t);
    const setup = `
import builtins, fcntl, json, os, pathlib, runpy, sys
sys.argv.pop(0)
path = pathlib.Path(sys.argv[-2])
probe = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
action = '${action}'
lock, replace, emit = fcntl.flock, os.replace, builtins.print
def acquire(fd, flags):
    assert flags == fcntl.LOCK_EX | fcntl.LOCK_NB
    if action == 'swapped':
        temp = path.with_suffix('.new')
        temp.write_bytes(path.read_bytes())
        temp.chmod(0o600)
        replace(temp, path)
    lock(fd, flags)
def verify(message, **kwargs):
    if 'result' in json.loads(message):
        try:
            lock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise AssertionError('result issued without an exclusive lock')
    emit(message, **kwargs)
def forbidden(*args, **kwargs):
    raise AssertionError('unexpected publication or sync')
if action == 'busy':
    lock(probe, fcntl.LOCK_SH)
fcntl.flock, os.replace, os.fsync, builtins.print = acquire, forbidden, forbidden, verify
runpy.run_path(sys.argv[0], run_name='__main__')
`;
    run(trial, { setup, displaced: action === 'locked', swapped: action === 'swapped' });
  });
}
