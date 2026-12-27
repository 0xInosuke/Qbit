import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

const script = fileURLToPath(new URL('../lab/payment_concurrent.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lookup = node => ({ node, command: 'lookup-return' });
const create = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });

function snapshot(path) {
  const { dev, ino, ctimeNs, mtimeNs, mode, nlink } = lstatSync(path, { bigint: true });
  return { generation: [dev, ino, ctimeNs], mtimeNs, mode, nlink, bytes: readFileSync(path, 'utf8') };
}

function fixture(t, fork) {
  const source = new URL(`../evidence/v0.12-dev.18/fork-${fork}-proc.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(source, 'utf8'));
  const { signedDigest, txid } = controller.before;
  const miner = events[36], wallet = events[38];
  const intent = line({ signedDigest, state: 'unknown', txid, version: 1 });
  const confirmed = line({ blockHash: miner.tip, height: 105, signedDigest, state: 'confirmed', txid, version: 1 });
  assert.equal(digest(intent), controller.steps[3].beforeSha256);
  assert.equal(digest(confirmed), controller.steps[3].afterSha256);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-concurrent-'));
  const path = join(dir, 'intent.json');
  const children = new Map();
  t.after(async () => {
    for (const child of children.keys()) child.kill('SIGKILL');
    await Promise.allSettled(children.values());
    rmSync(dir, { recursive: true, force: true });
  });
  create(path, intent);
  return { children, dir, path, miner, wallet, intent, confirmed };
}

function launch({ children, dir, path, wallet }) {
  const child = spawn('python3', ['-I', '-B', script, wallet.id, path], { cwd: dir, env: {}, timeout: 15_000 });
  const closed = once(child, 'close');
  children.set(child, closed);
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read() {
    const { value, done } = await output.next();
    if (done) return undefined;
    // Preserve the exact nanosecond timestamp even above Number.MAX_SAFE_INTEGER.
    return JSON.parse(value, (_, v, context) => typeof v === 'number' ? BigInt(context.source) : v);
  }
  async function expectExit(code) {
    assert.equal(await read(), undefined);
    assert.deepEqual(await closed, [code, null]);
    children.delete(child);
  }
  return { read, input: child.stdin, expectExit };
}

// Hold all wallet responses until every process has opened the original
// journal and completed its own miner lookup. No scheduling delays needed.
async function contenders(trial, count) {
  const before = snapshot(trial.path);
  const workers = Array.from({ length: count }, () => launch(trial));
  await Promise.all(workers.map(async ({ read, input }) => {
    assert.deepEqual(await read(), { mode: 'recover', journalSha256: digest(before.bytes) });
    assert.deepEqual(await read(), lookup('B'));
    input.write(line(trial.miner));
    assert.deepEqual(await read(), lookup(trial.wallet.id));
  }));
  assert.deepEqual(snapshot(trial.path), before);
  return workers;
}

async function finish(trial, worker) {
  worker.input.end(line(trial.wallet));
  let result = await worker.read();
  if (result?.waiting) {
    assert.deepEqual(result, { waiting: true });
    result = await worker.read();
  }
  await worker.expectExit(0);
  const after = snapshot(trial.path);
  assert.equal(after.bytes, trial.confirmed);
  assert.equal(after.mode & 0o777n, 0o600n);
  assert.equal(after.nlink, 1n);
  assert.deepEqual(result, {
    result: 'confirmed', outcome: result.outcome,
    journalSha256: digest(trial.confirmed), generation: after.generation,
  });
  return result.outcome;
}

for (const [fork, role, count] of [['a', 'C', 2], ['c', 'A', 3]]) {
  test(`${count} processes checking wallet ${role} publish once and agree on the same file`, async t => {
    const trial = fixture(t, fork);
    const original = snapshot(trial.path);
    const workers = await contenders(trial, count);
    const outcomes = await Promise.all(workers.map(worker => finish(trial, worker)));
    assert.deepEqual(outcomes.sort(), ['published', ...Array(count - 1).fill('reused')]);
    const committed = snapshot(trial.path);
    assert.notEqual(committed.generation[1], original.generation[1]);
    const [later] = await contenders(trial, 1);
    assert.equal(await finish(trial, later), 'reused');
    assert.deepEqual(snapshot(trial.path), committed);
    assert.deepEqual(readdirSync(trial.dir), ['intent.json']);
  });

  test(`a late wallet ${role} reader still needs a valid response after another process succeeds`, async t => {
    const trial = fixture(t, fork);
    const [writer, inconsistent, interrupted, valid] = await contenders(trial, 4);
    assert.equal(await finish(trial, writer), 'published');
    const committed = snapshot(trial.path);
    inconsistent.input.end(line({ ...trial.wallet, utxoHash: trial.miner.branch.orphan }));
    interrupted.input.end();
    await Promise.all([inconsistent.expectExit(1), interrupted.expectExit(1)]);
    assert.equal(await finish(trial, valid), 'reused');
    assert.deepEqual(snapshot(trial.path), committed);
  });
}

for (const [reason, substitute] of [
  ['a replacement unresolved record', trial => trial.intent],
  ['a confirmation for a different block', trial => trial.confirmed.replace(trial.miner.tip, trial.miner.branch.orphan)],
  ['a different signed payment', trial => trial.confirmed.replace(trial.miner.spend.signedDigest, trial.miner.credit.signedDigest)],
]) {
  test(`a waiting process cannot acknowledge or overwrite ${reason}`, async t => {
    const trial = fixture(t, 'a');
    const [worker] = await contenders(trial, 1);
    const replacement = substitute(trial);
    assert.notEqual(replacement, trial.confirmed);
    create(trial.path + '.new', replacement);
    renameSync(trial.path + '.new', trial.path);
    const changed = snapshot(trial.path);
    worker.input.end(line(trial.wallet));
    await worker.expectExit(1);
    assert.deepEqual(snapshot(trial.path), changed);
  });
}

test('concurrent recovery rejects an exposed or linked journal before any network request', async t => {
  const trial = fixture(t, 'c');
  chmodSync(trial.path, 0o644);
  await launch(trial).expectExit(1);
  chmodSync(trial.path, 0o600);
  linkSync(trial.path, trial.path + '.link');
  await launch(trial).expectExit(1);
  assert.equal(snapshot(trial.path).bytes, trial.intent);
});

test('matching bytes written in place cannot impersonate an atomic confirmation', async t => {
  const trial = fixture(t, 'a');
  const [worker] = await contenders(trial, 1);
  const original = snapshot(trial.path);
  writeFileSync(trial.path, trial.confirmed);
  const changed = snapshot(trial.path);
  assert.equal(changed.generation[1], original.generation[1]);
  worker.input.end(line(trial.wallet));
  await worker.expectExit(1);
  assert.deepEqual(snapshot(trial.path), changed);
});

test('a reader reopening an existing confirmation rejects a byte-identical replacement', async t => {
  const trial = fixture(t, 'c');
  writeFileSync(trial.path, trial.confirmed);
  const [worker] = await contenders(trial, 1);
  create(trial.path + '.new', trial.confirmed);
  renameSync(trial.path + '.new', trial.path);
  const changed = snapshot(trial.path);
  worker.input.end(line(trial.wallet));
  await worker.expectExit(1);
  assert.deepEqual(snapshot(trial.path), changed);
});
