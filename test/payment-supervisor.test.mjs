import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../lab/payment_supervisor.py', import.meta.url));
const line = row => JSON.stringify(row) + '\n';
const lookup = node => ({ node, command: 'lookup-return' });

// The child sees only its private directory, the configured wallet role and
// replies to its own queries. The previous supervisor's state stays here.
function fixture(t, fork) {
  const source = new URL(`../evidence/v0.12-dev.16/fork-${fork}-proc.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(source, 'utf8'));
  const { signedDigest, txid } = controller.before;
  const [miner, wallet] = controller.steps.at(-1).reads.map(i => events[i]);
  const opened = { mode: 'recover', journalSha256: controller.steps[0].beforeSha256 };
  const dir = mkdtempSync(join(tmpdir(), 'qbit-supervisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'intent.json');
  const intent = line({ signedDigest, state: 'unknown', txid, version: 1 });
  writeFileSync(path, intent, { flag: 'wx', mode: 0o600 });
  const confirmed = line({ blockHash: miner.tip, height: 105, signedDigest, state: 'confirmed', txid, version: 1 });
  return { dir, path, opened, miner, wallet, events, intent, confirmed };
}

function snapshot(path) {
  if (!existsSync(path)) return null;
  const { ino, ctimeNs, mtimeNs, mode } = statSync(path, { bigint: true });
  return { ino, ctimeNs, mtimeNs, mode, text: readFileSync(path, 'utf8') };
}

async function recover(trial, { role = trial.wallet.id, miner = trial.miner, wallet = trial.wallet,
  outcome = 'reject', onWallet } = {}) {
  const { dir, path, opened, confirmed } = trial;
  let original = snapshot(path);
  const child = spawn('python3', ['-I', '-B', script, 'recover', role, path], {
    cwd: dir, env: {}, timeout: 5000,
  });
  const closed = once(child, 'close');
  const expected = [opened, lookup('B'), lookup(role)];
  if (outcome === 'confirm') expected.push({ result: 'confirmed' });
  let count = 0;
  try {
    for await (const text of createInterface({ input: child.stdout })) {
      assert.deepEqual(JSON.parse(text), expected[count++]);
      if (count <= 3) assert.deepEqual(snapshot(path), original);
      if (count === 2) child.stdin.write(line(miner));
      if (count === 3) {
        if (onWallet) {
          onWallet(path);
          original = snapshot(path);
        }
        if (outcome === 'kill') child.kill('SIGKILL');
        else child.stdin.end(wallet === null ? '' : line(wallet));
      }
    }
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }
  const status = await closed;
  assert.deepEqual(readdirSync(dir), original ? ['intent.json'] : []);
  if (outcome === 'confirm') {
    assert.deepEqual(status, [0, null]);
    assert.equal(count, 4);
    assert.equal(readFileSync(path, 'utf8'), confirmed);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } else {
    assert.deepEqual(status, outcome === 'kill' ? [null, 'SIGKILL'] : [1, null]);
    assert.equal(count, { invalid: 0, badMiner: 2, reject: 3, kill: 3 }[outcome]);
    assert.deepEqual(snapshot(path), original);
  }
}

for (const fork of ['a', 'c']) {
  const role = fork === 'a' ? 'C' : 'A';

  test(`cold recovery with wallet ${role} checks both nodes after EOF and a second SIGKILL`, async t => {
    const trial = fixture(t, fork);
    await recover(trial, { wallet: null });
    await recover(trial, { outcome: 'kill' });
    await recover(trial, { outcome: 'confirm' });
  });

  test(`cold recovery with wallet ${role} rejects stale miner reads and inconsistent replies`, async t => {
    const trial = fixture(t, fork);
    const { events, miner, wallet } = trial;
    for (const row of [events[29], events[34], { ...miner, index: { ...miner.index, readBlocks: false } }]) {
      await recover(trial, { outcome: 'badMiner', miner: row });
    }
    for (const row of [
      { ...wallet, id: fork.toUpperCase() },
      { ...wallet, tip: wallet.branch.orphan },
      { ...wallet, utxoHash: events[29].utxoHash },
      { ...wallet, walletLocked: false },
      { ...wallet, spend: { ...wallet.spend, signedDigest: wallet.credit.signedDigest } },
    ]) await recover(trial, { wallet: row });
  });

  test(`cold recovery with wallet ${role} preserves a concurrent edit during the wallet lookup`, async t => {
    const trial = fixture(t, fork);
    await recover(trial, { onWallet(path) {
      writeFileSync(path + '.new', trial.intent, { mode: 0o600 });
      renameSync(path + '.new', path);
    } });
    await recover(trial, { onWallet: path => writeFileSync(path, trial.intent.replace('unknown', 'pending')) });
  });
}

test('invalid roles and missing, malformed or exposed intents fail before any lookup', async t => {
  const trial = fixture(t, 'a');
  await recover(trial, { role: 'B', outcome: 'invalid' });
  chmodSync(trial.path, 0o644);
  await recover(trial, { outcome: 'invalid' });
  chmodSync(trial.path, 0o600);
  writeFileSync(trial.path, trial.intent.trimEnd());
  await recover(trial, { outcome: 'invalid' });
  rmSync(trial.path);
  await recover(trial, { outcome: 'invalid' });
});
