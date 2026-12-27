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

const worker = fileURLToPath(new URL('../lab/payment_split.py', import.meta.url));
const line = value => JSON.stringify(value) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const split = { result: 'split', minerHeight: 114, walletHeight: 115, exit: 79 };

// Rearrange archived dev.37 observations as CLI inputs. The live dev.38
// trials separately mine a block while the worker waits for the wallet.
function fixture(t, fork = 'a', topology = 'proc') {
  const url = new URL(`../evidence/v0.12-dev.37/fork-${fork}-${topology}.json`, import.meta.url);
  const { controller, events } = JSON.parse(readFileSync(url));
  const { signedDigest, txid } = controller.before;
  const receipt = ({ tip, height }) => line({
    blockHash: tip, height, signedDigest, state: 'confirmed', txid, version: 1,
  });
  const before = receipt(events[99]);
  const after = receipt(events[117]);
  assert.equal(hash(before), controller.renewal.journalSha256);
  assert.equal(hash(after), controller.reconfirmation.first.journalSha256);
  const confirmed = { result: 'confirmed', height: 113, journalSha256: hash(after), directorySynced: true };

  const wallet = fork === 'a' ? 'C' : 'A';
  const peer = index => index % 2 ? wallet : 'B';
  const reads = (...heights) => heights.map((height, index) => {
    const event = height === 112 ? 'renewal-displaced' : `return-depth-${height}`;
    const row = events.find(row => row.id === peer(index) && row.event === event);
    assert.equal(row.height, height);
    return structuredClone(row);
  });

  const dir = mkdtempSync(join(tmpdir(), 'qbit-split-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipt.json');
  const create = (file, bytes) => writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  const stat = () => lstatSync(path, { bigint: true });
  create(path, before);

  async function run(rows, expected, swap = false) {
    const original = readFileSync(path, 'utf8');
    let visible = stat();
    const child = spawn('python3', ['-I', '-B', worker, wallet, path], {
      cwd: dir, env: {}, timeout: 10_000, killSignal: 'SIGKILL',
    });
    const closed = once(child, 'close');
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const expect = async value => assert.deepEqual(JSON.parse((await replies.next()).value), value);
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    try {
      await expect({ mode: 'recover-split', journalSha256: hash(original) });
      for (const [index, row] of rows.entries()) {
        await expect({ node: peer(index), command: 'lookup-return' });
        if (swap && index === rows.length - 1) {
          // A second writer wins while the final wallet reply is pending.
          create(path + '.new', original);
          renameSync(path + '.new', path);
          assert.notEqual(stat().ino, visible.ino);
          visible = stat();
        }
        child.stdin.write(line(row));
      }
      child.stdin.end();
      if (expected) await expect(expected);
      assert.equal((await replies.next()).done, true);
      assert.deepEqual(await closed, [expected ? expected.exit ?? 0 : 1, null], error);
      assert.equal(error, expected ? '' : 'Split recovery stopped.\n');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed;
    }
    const replaced = expected?.outcome === 'replaced';
    const final = stat();
    assert.deepEqual(readdirSync(dir), ['receipt.json']);
    assert.equal(readFileSync(path, 'utf8'), replaced ? after : original);
    assert.equal(final.mode & 0o777n, 0o600n);
    if (replaced) assert.notEqual(final.ino, visible.ino);
    else for (const field of ['ino', 'mtimeNs', 'ctimeNs', 'nlink']) assert.equal(final[field], visible[field]);
  }
  return { reads, run, confirmed };
}

for (const fork of ['a', 'c']) {
  for (const topology of ['proc', 'vm']) {
    test(`either split pair defers recovery until a stable retry (${topology} fork ${fork})`, async t => {
      const { reads, run, confirmed } = fixture(t, fork, topology);
      await run(reads(114, 115), split);
      await run(reads(114, 114, 114, 115), split);
      await run(reads(115, 115, 115, 115), { ...confirmed, outcome: 'replaced' });
      await run(reads(116, 116), { ...confirmed, outcome: 'reused' });
    });
  }
}

test('a pending payment and a tip change between complete pairs retain distinct outcomes', async t => {
  const { reads, run } = fixture(t);
  await run(reads(112, 112, 112, 112), { result: 'displaced', height: 112, pending: true, exit: 77 });
  await run(reads(114, 114, 115, 115), { result: 'advanced', fromHeight: 114, toHeight: 115, exit: 78 });
});

test('a split also withholds acknowledgement of an already replaced receipt', async t => {
  const { reads, run, confirmed } = fixture(t, 'c', 'vm');
  await run(reads(115, 115, 115, 115), { ...confirmed, outcome: 'replaced' });
  await run(reads(115, 116), { ...split, minerHeight: 115, walletHeight: 116 });
  await run(reads(116, 116), { ...confirmed, outcome: 'reused' });
});

for (const heights of [[115, 114], [114, 116], [112, 114], [114, 114, 115, 116]]) {
  test(`reads at ${heights.join(', ')} cannot establish a single intervening child`, async t => {
    const { reads, run } = fixture(t);
    await run(reads(...heights));
  });
}

for (const [reason, change] of [
  ['an unrelated parent', row => row.previous = row.descendants[0] = hash('different parent')],
  ['another payment block', row => row.activeInclusion.hash = row.debit.blockHash = hash('other payment block')],
  ['a stale ledger digest', (row, miner) => row.utxoHash = miner.utxoHash],
  ['a changed signed payment', row => row.signedDigest = hash('other payment')],
  ['an unlocked wallet', row => row.walletLocked = false],
  ['a second debit', row => row.debit.sends++],
  ['a different fee', row => row.debit.feeSats++],
  ['a wallet restart', row => row.boot = randomUUID()],
]) {
  test(`a split pair with ${reason} fails without issuing a retry notice`, async t => {
    const { reads, run } = fixture(t, 'a', 'vm');
    const rows = reads(114, 114, 114, 115);
    change(rows[3], rows[2]);
    await run(rows);
  });
}

test('the first split requires two independent guest identities', async t => {
  const { reads, run } = fixture(t, 'a', 'vm');
  const rows = reads(114, 115);
  rows[1].boot = rows[0].boot;
  await run(rows);
});

test('the second miner read must match the first pair before a split can be reported', async t => {
  const { reads, run } = fixture(t, 'c', 'vm');
  const rows = reads(114, 114, 114, 115);
  rows[2].utxoHash = hash('other ledger at the same height');
  await run(rows);
});

test('an identical receipt replacement during either split invalidates the reader', async t => {
  const { reads, run } = fixture(t);
  await run(reads(114, 115), undefined, true);
  await run(reads(114, 114, 114, 115), undefined, true);
});
