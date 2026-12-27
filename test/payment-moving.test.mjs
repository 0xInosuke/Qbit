import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../lab/payment_moving.py', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const line = value => JSON.stringify(value) + '\n';

// Replay prior guest observations in a different order. The live trials
// independently mine the intervening block while the worker is waiting.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.36/fork-${fork}-${topology}.json`, import.meta.url);
  const { events, controller } = JSON.parse(readFileSync(url));
  const { txid, signedDigest } = controller.before;
  const receipt = ({ height, tip }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = receipt(events[99]);
  const after = receipt(events[117]);
  assert.equal(hash(before), controller.renewal.journalSha256);
  assert.equal(hash(after), controller.reconfirmation.first.journalSha256);

  const online = fork === 'a' ? 'C' : 'A';
  const pair = height => ['B', online].map(node => {
    const event = height === 112 ? 'renewal-displaced' : `return-depth-${height}`;
    const row = events.find(row => row.event === event && row.id === node);
    assert.equal(row.height, height);
    return structuredClone(row);
  });
  const dir = mkdtempSync(join(tmpdir(), 'qbit-moving-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipt.json');
  const create = (name, bytes) => writeFileSync(name, bytes, { flag: 'wx', mode: 0o600 });
  create(path, before);
  const stat = () => lstatSync(path, { bigint: true });

  async function run(rows, outcome = 'invalid', swap = false) {
    const bytes = readFileSync(path, 'utf8');
    let original = stat();
    const child = spawn('python3', ['-I', '-B', worker, online, path], {
      env: {}, cwd: dir, timeout: 10_000, killSignal: 'SIGKILL',
    });
    const closed = once(child, 'close');
    const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let error = '';
    child.stderr.on('data', data => { error += data; });
    const expect = async message => assert.deepEqual(JSON.parse((await output.next()).value), message);
    try {
      await expect({ mode: 'recover-moving', journalSha256: hash(bytes) });
      for (const [i, row] of rows.entries()) {
        await expect({ node: i % 2 ? online : 'B', command: 'lookup-return' });
        if (swap && i === 2) {
          // Replace the file with identical bytes between the two reads.
          create(path + '.new', bytes);
          renameSync(path + '.new', path);
          assert.notEqual(stat().ino, original.ino);
          original = stat();
        }
        child.stdin.write(line(row));
      }
      child.stdin.end();
      const status = { advanced: 78, displaced: 77, invalid: 1, replaced: 0, reused: 0 }[outcome];
      if (status === 78) await expect({
        result: 'advanced', fromHeight: rows[0].height, toHeight: rows[2].height, exit: 78,
      });
      if (status === 77) await expect({ result: 'displaced', height: 112, pending: true, exit: 77 });
      if (status === 0) await expect({
        result: 'confirmed', outcome, height: 113, journalSha256: hash(after), directorySynced: true,
      });
      assert.equal((await output.next()).done, true);
      assert.deepEqual(await closed, [status, null], error);
      assert.equal(error, status === 1 ? 'Moving recovery stopped.\n' : '');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed;
    }
    const final = stat();
    assert.deepEqual(readdirSync(dir), ['receipt.json']);
    assert.equal(readFileSync(path, 'utf8'), outcome === 'replaced' ? after : bytes);
    assert.equal(final.mode & 0o777n, 0o600n);
    if (outcome === 'replaced') assert.notEqual(final.ino, original.ino);
    else for (const key of ['ino', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(final[key], original[key]);
  }
  return { pair, run };
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`a moving tip defers receipt replacement until a stable retry (${topology} fork ${fork})`, async t => {
      const { pair, run } = fixture(t, fork, topology);
      await run([...pair(112), ...pair(112)], 'displaced');
      await run([...pair(114), ...pair(115)], 'advanced');
      await run([...pair(115), ...pair(116)], 'advanced');
      await run([...pair(116), ...pair(116)], 'replaced');
      await run(pair(116), 'reused');
    });
  }
}

for (const [from, to] of [[112, 114], [114, 112], [114, 116], [116, 115]]) {
  test(`a change from ${from} to ${to} cannot qualify as one new confirmation`, async t => {
    const { pair, run } = fixture(t);
    await run([...pair(from), ...pair(to)]);
  });
}

for (const [reason, change] of [
  ['a stale UTXO digest', (row, prior) => row.utxoHash = prior.utxoHash],
  ['another payment block', row => row.activeInclusion.hash = hash('another 113')],
  ['another parent at 112', row => row.activeInclusion.previous = hash('another 112')],
  ['an unrelated ancestor', row => row.descendants[0] = hash('another 114')],
  ['a different displaced branch', row => row.inclusion.previous = hash('another 110')],
  ['changed history', row => row.branch.block105 = hash('another 105')],
  ['restarted guests', row => row.boot = randomUUID()],
]) {
  test(`even two agreeing peers cannot report a child with ${reason}`, async t => {
    const { pair, run } = fixture(t, 'c', 'vm');
    const first = pair(115);
    const second = pair(116);
    for (const row of second) change(row, first[0]);
    await run([...first, ...second]);
  });
}

test('a tip change within either pair cannot trigger an advance notice', async t => {
  const { pair, run } = fixture(t);
  const split = [pair(114)[0], pair(115)[1]];
  await run(split);
  await run([...pair(114), ...split]);
});

test('a new block cannot excuse an altered return debit, fee or signed transaction', async t => {
  const { pair, run } = fixture(t);
  for (const change of [
    row => row.debit.sends++,
    row => row.debit.feeSats++,
    row => row.signedDigest = hash('different bytes'),
  ]) {
    const rows = [...pair(114), ...pair(115)];
    change(rows.at(-1));
    await run(rows);
  }
});

test('an identical file swapped between reads blocks both deferral and publication', async t => {
  const { pair, run } = fixture(t);
  await run([...pair(114), ...pair(115)], 'invalid', true);
  await run([...pair(115), ...pair(115)], 'invalid', true);
  await run([...pair(115), ...pair(115)], 'replaced');
  await run(pair(116), 'reused');
});
