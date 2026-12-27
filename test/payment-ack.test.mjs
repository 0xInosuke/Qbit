import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../lab/payment_ack.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const digest = text => createHash('sha256').update(text).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });
const create = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });

function fixture(t, fork) {
  const source = new URL(`../evidence/v0.12-dev.17/fork-${fork}-proc.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(source, 'utf8'));
  const { signedDigest, txid } = controller.before;
  const miner = events[36], wallet = events[38];
  const intent = line({ signedDigest, state: 'unknown', txid, version: 1 });
  const confirmed = line({ blockHash: miner.tip, height: 105, signedDigest, state: 'confirmed', txid, version: 1 });
  assert.equal(digest(intent), controller.steps.at(-1).beforeSha256);
  assert.equal(digest(confirmed), controller.steps.at(-1).afterSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-ack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'intent.json'), miner, wallet, intent, confirmed };
}

// atime can change on a read. A new inode or changed ctime would expose
// a second write even when the bytes match the original confirmation.
function snapshot(path) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  const { ino, mode, ctimeNs, mtimeNs, nlink } = info;
  return { ino, mode, ctimeNs, mtimeNs, nlink, bytes: readFileSync(path, 'utf8') };
}

async function recover(trial, expected, options = {}) {
  const { dir, path, confirmed } = trial;
  const { miner = trial.miner, wallet = trial.wallet, beforeReply } = options;
  const role = trial.wallet.id;
  let original = snapshot(path);
  const files = readdirSync(dir);
  const child = spawn('python3', ['-I', '-B', script, role, path], { cwd: dir, env: {}, timeout: 5000 });
  const closed = once(child, 'close');
  const messages = [];
  if (expected !== 'invalid') {
    messages.push({ mode: 'recover', journalSha256: digest(original.bytes) }, lookup('B'));
    if (expected !== 'badMiner') messages.push(lookup(role));
    if (expected === 'write' || expected === 'replay') messages.push({ result: 'confirmed' });
  }

  let count = 0;
  try {
    for await (const text of createInterface({ input: child.stdout })) {
      assert.deepEqual(JSON.parse(text), messages[count++]);
      if (count <= 3) assert.deepEqual(snapshot(path), original);
      if (count === 2) child.stdin.write(line(miner));
      if (count === 3) {
        if (beforeReply) {
          beforeReply(path);
          original = snapshot(path);
        }
        child.stdin.end(wallet === null ? '' : line(wallet));
      }
      if (count === 4) assert.equal(snapshot(path).bytes, confirmed);
    }
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }

  const [code, signal] = await closed;
  assert.equal(signal, null);
  assert.equal(count, messages.length);
  assert.equal(code, expected === 'write' || expected === 'replay' ? 0 : 1);
  assert.deepEqual(readdirSync(dir), files);
  if (expected === 'write') {
    const after = snapshot(path);
    assert.equal(after.bytes, confirmed);
    assert.equal(after.mode & 0o777n, 0o600n);
    assert.notEqual(after.ino, original.ino);
  } else {
    assert.deepEqual(snapshot(path), original);
  }
}

for (const [fork, role] of [['a', 'C'], ['c', 'A']]) {
  test(`wallet ${role} revalidates a committed payment twice without another journal write`, async t => {
    const trial = fixture(t, fork);
    create(trial.path, trial.intent);
    await recover(trial, 'write');
    await recover(trial, 'replay');
    await recover(trial, 'replay');
  });

  test(`wallet ${role} refuses to move a saved confirmation to another block even when both nodes agree`, async t => {
    const trial = fixture(t, fork);
    create(trial.path, trial.confirmed.replace(trial.miner.tip, trial.miner.branch.orphan));
    await recover(trial, 'reject');
  });

  test(`wallet ${role} requires fresh consistent replies before acknowledging a saved payment`, async t => {
    const trial = fixture(t, fork);
    const { wallet, miner } = trial;
    create(trial.path, trial.confirmed);
    await recover(trial, 'badMiner', { miner: { ...miner, index: { ...miner.index, stale: true } } });
    await recover(trial, 'reject', { wallet: null });
    await recover(trial, 'reject', { wallet: { ...wallet, utxoHash: wallet.branch.orphan } });
    await recover(trial, 'reject', { wallet: { ...wallet, wallet: { ...wallet.wallet, pendingSats: 1 } } });
    await recover(trial, 'replay');
  });

  test(`wallet ${role} aborts if a concurrent writer replaces an identical confirmation`, async t => {
    const trial = fixture(t, fork);
    create(trial.path, trial.confirmed);
    await recover(trial, 'reject', { beforeReply(path) {
      create(path + '.new', trial.confirmed);
      renameSync(path + '.new', path);
    } });
  });
}

test('recovery rejects malformed or ambiguous journals before reading either node', async t => {
  const trial = fixture(t, 'a');
  const { path, confirmed, intent } = trial;
  await recover(trial, 'invalid');
  for (const bytes of [
    intent.replace('unknown', 'pending'),
    confirmed.replace('105,', '103,'),
    confirmed.replace('105,', '105.0,'),
    confirmed.replace(trial.miner.tip, '0'.repeat(64)),
    confirmed.replace('"version":1', '"version":1,"version":1'),
    confirmed.trimEnd(),
  ]) {
    writeFileSync(path, bytes, { mode: 0o600 });
    await recover(trial, 'invalid');
  }
});

test('recovery refuses exposed, hard-linked and symlinked confirmations before any lookup', async t => {
  const trial = fixture(t, 'c');
  const { path, dir, confirmed } = trial;
  create(path, confirmed);
  chmodSync(dir, 0o755);
  await recover(trial, 'invalid');
  chmodSync(dir, 0o700);
  chmodSync(path, 0o644);
  await recover(trial, 'invalid');
  chmodSync(path, 0o600);
  const copy = join(dir, 'other.json');
  linkSync(path, copy);
  await recover(trial, 'invalid');
  rmSync(path);
  symlinkSync(copy, path);
  await recover(trial, 'invalid');
});
