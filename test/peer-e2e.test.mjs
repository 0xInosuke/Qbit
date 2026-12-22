import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchChain, persist } from '../peer.mjs';
import { loadChain } from '../store.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Chain, GENESIS, UNIT } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';

const cli = fileURLToPath(new URL('../peer.mjs', import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'qbit-peer-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(stop => stop()));
    await rm(dir, { recursive: true, force: true });
  });

  async function launch(file, args = [], expectFailure = false) {
    const child = spawn(process.execPath, [cli, '--file', file, '--port', '0', ...args], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        return await closed;
      } finally {
        clearTimeout(timer);
        running.delete(stop);
      }
    }
    running.add(stop);

    const lines = createInterface({ input: child.stdout });
    const ready = new Promise(resolve => lines.once('line', line => resolve({ line })));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    let result;
    try {
      result = await Promise.race([ready, closed]);
    } finally {
      clearTimeout(timer);
    }
    if (expectFailure) {
      assert.ok(Number.isInteger(result.code) && result.code > 0,
        'expected a clean refusal to start, got ' + JSON.stringify(result) + ' ' + stderr);
      return;
    }

    assert.ok(result.line, 'peer exited before reporting readiness: ' + JSON.stringify(result) + ' ' + stderr);
    const info = JSON.parse(result.line);
    assert.equal(info.pid, child.pid);
    assert.ok(Number.isInteger(info.port) && info.port > 0 && info.port <= 65535);
    async function get(route) {
      const response = await fetch('http://127.0.0.1:' + info.port + route, {
        signal: AbortSignal.timeout(4000), headers: { Connection: 'close' },
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const status = await get('/status');
    const blocks = await get('/blocks');
    assert.equal(status.height, info.height);
    assert.equal(status.tip, info.tip);
    assert.equal(blocks.length, info.height + 1);
    assert.equal(blocks.at(-1).hash, info.tip);
    assert.deepEqual(blocks[0], GENESIS);
    return { ...info, blocks, stop, get };
  }
  return { launch, a: join(dir, 'a.json'), b: join(dir, 'b.json') };
}

test('independent peers retain ties, adopt a longer fork and replay it after restart', async t => {
  const { launch, a, b } = await fixture(t);
  const alice = createWallet().address;
  const bob = createWallet().address;
  const first = await launch(a, ['--init', '--mine', alice]);
  const second = await launch(b, ['--init', '--mine', bob]);
  assert.notEqual(first.pid, second.pid);
  assert.equal(first.height, 1);
  assert.equal(second.height, 1);
  assert.notEqual(first.tip, second.tip);

  assert.deepEqual(await second.stop(), { code: 0, signal: null });
  const tied = await launch(b, ['--pull', String(first.port)]);
  assert.deepEqual(tied.blocks, second.blocks);

  await first.stop();
  const longer = await launch(a, ['--mine', alice]);
  assert.equal(longer.height, 2);
  assert.deepEqual(longer.blocks.slice(0, 2), first.blocks);
  await longer.stop();
  const kept = await launch(a, ['--pull', String(tied.port)]);
  assert.deepEqual(kept.blocks, longer.blocks);

  await tied.stop();
  const synced = await launch(b, ['--pull', String(kept.port)]);
  assert.deepEqual(synced.blocks, longer.blocks);
  await kept.stop();
  await synced.stop();

  // No remote process is left to supply the adopted branch on restart.
  const restored = await launch(b);
  assert.deepEqual(restored.blocks, longer.blocks);
  const verifier = new Chain();
  verifier.sync(restored.blocks);
  assert.equal(verifier.balance(alice), 100 * UNIT);
  assert.equal(verifier.balance(bob), 0);
});

test('initialization never replaces a file and restart preserves corrupt input', async t => {
  const { launch, a } = await fixture(t);
  const miner = createWallet().address;
  const peer = await launch(a, ['--init', '--mine', miner]);
  await peer.stop();
  const saved = await readFile(a);
  await launch(a, ['--init'], true);
  assert.deepEqual(await readFile(a), saved);

  const corrupt = saved.subarray(0, Math.floor(saved.length / 2));
  await writeFile(a, corrupt);
  await launch(a, ['--mine', miner], true);
  assert.deepEqual(await readFile(a), corrupt);
  await launch(a, ['--init'], true);
  assert.deepEqual(await readFile(a), corrupt);
});

async function source(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('following peer keeps its verified ledger on bad data and catches up on next pull', async t => {
  const { launch, b } = await fixture(t);
  const alice = createWallet(), bob = createWallet();
  const upstream = new Chain();
  upstream.mine(alice.address);
  const first = upstream.tip;
  let hits = 0;
  const port = await source(t, (req, res) => {
    const blocks = upstream.snapshot();
    if (++hits === 2) blocks[2].transactions[0].signature = '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(blocks));
  });
  const peer = await launch(b, ['--init', '--pull', String(port), '--follow']);
  assert.equal(peer.tip, first);
  const post = await fetch('http://127.0.0.1:' + peer.port + '/blocks', { method: 'POST' });
  assert.equal(post.status, 405);
  upstream.mine(alice.address, [upstream.payment(alice, bob.address, UNIT)]);
  const deadline = Date.now() + 18_000;
  while (hits < 2 && Date.now() < deadline) await delay(100);
  assert.equal(hits, 2);
  await delay(150);
  assert.equal((await peer.get('/status')).tip, first);
  assert.equal(loadChain(b).tip, first);
  while ((await peer.get('/status')).tip !== upstream.tip && Date.now() < deadline) await delay(100);
  assert.ok(hits >= 3);
  assert.equal((await peer.get('/status')).tip, upstream.tip);
  assert.equal(loadChain(b).balance(bob.address), UNIT);
  await peer.stop();
});

test('peer transfer rejects redirects, oversized responses, and non-port targets', async t => {
  const port = await source(t, (_, res) => {
    res.writeHead(302, { Location: '/blocks' }).end();
  });
  await assert.rejects(fetchChain(port), /JSON/);
  const huge = await source(t, (_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '20000000' });
    res.end('[]');
  });
  await assert.rejects(fetchChain(huge), /16 MiB/);
  for (const input of ['localhost', '0', '70000', '1/path']) {
    await assert.rejects(fetchChain(input), /port/);
  }
});

test('writer lock and tip check prevent an out-of-date writer replacing the ledger', async t => {
  const { a } = await fixture(t);
  const chain = new Chain();
  persist(a, chain, null);
  const old = chain.tip;
  chain.mine(createWallet().address);
  await writeFile(a + '.lock', 'occupied');
  assert.throws(() => persist(a, chain, old), { code: 'EEXIST' });
  assert.equal(loadChain(a).tip, old);
  assert.equal(await readFile(a + '.lock', 'utf8'), 'occupied');
  await rm(a + '.lock');
  persist(a, chain, old);
  assert.throws(() => persist(a, new Chain(), old), /Another process/);
  assert.equal(loadChain(a).tip, chain.tip);
});

test('peer accepts a signed transaction file without access to a wallet and rejects replay', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), payee = createWallet(), miner = createWallet();
  const source = new Chain();
  source.mine(payer.address);
  const tx = source.payment(payer, payee.address, 250000000);
  await writeFile(a, JSON.stringify(source.snapshot()));
  const args = ['--tx', b, '--mine', miner.address];
  await writeFile(b, JSON.stringify({ ...tx, signature: '' }));
  await launch(a, args, true);
  assert.equal(loadChain(a).tip, source.tip);
  await writeFile(b, JSON.stringify(tx));
  const peer = await launch(a, args);
  assert.equal(peer.height, 2);
  await peer.stop();
  await launch(a, args, true);
  const restored = loadChain(a);
  assert.equal(restored.tip, peer.tip);
  assert.equal(restored.balance(payee.address), 250000000);
});

test('opt-in pool survives restart, rejects a competing file and is cleared by mining', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), payee = createWallet(), miner = createWallet();
  const chain = new Chain();
  chain.mine(payer.address);
  await writeFile(a, JSON.stringify(chain.snapshot()));
  const valid = chain.payment(payer, payee.address, 100);
  await writeFile(b, JSON.stringify(valid));
  const queued = await launch(a, ['--pool', '--tx', b]);
  assert.equal(queued.pending, 1);
  assert.equal(queued.tip, chain.tip);
  await queued.stop();
  await writeFile(b, JSON.stringify(chain.payment(payer, miner.address, 1)));
  await launch(a, ['--pool', '--tx', b], true);
  assert.deepEqual(JSON.parse(await readFile(a + '.pending', 'utf8')).entries, [valid]);
  const confirmed = await launch(a, ['--pool', '--mine', miner.address]);
  assert.equal(confirmed.pending, 0);
  assert.equal(confirmed.height, 2);
  assert.equal(loadChain(a).balance(payee.address), 100);
  assert.deepEqual(JSON.parse(await readFile(a + '.pending', 'utf8')).entries, []);
});

async function pendingOnDisk(file) {
  return JSON.parse(await readFile(file + '.pending', 'utf8')).entries;
}

test('delta relay imports one signed payment, ignores the duplicate and clears both caches after mining', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet(), miner = createWallet();
  const initial = new Chain();
  initial.mine(payer.address);
  const payment = initial.payment(payer, recipient.address, 7 * UNIT);
  await writeFile(a, JSON.stringify(initial.snapshot()));
  await writeFile(a + '.qtx', JSON.stringify(payment));
  const sender = await launch(a, ['--pool', '--relay', '--tx', a + '.qtx']);
  const args = ['--pool', '--relay', '--delta', '--pull', String(sender.port)];
  const receiver = await launch(b, ['--init', ...args]);
  assert.equal(receiver.sync.mode, 'delta');
  assert.equal(receiver.sync.receivedBlocks, 1);
  assert.equal(receiver.sync.relayAdded, 1);
  assert.equal(receiver.pending, 1);
  assert.deepEqual(await receiver.get('/pending?tip=' + sender.tip), [payment]);
  assert.deepEqual(await pendingOnDisk(b), [payment]);
  assert.equal(loadChain(b).balance(recipient.address), 0);
  await receiver.stop();

  const mined = await launch(b, [...args, '--mine', miner.address]);
  assert.equal(mined.sync.receivedBlocks, 0);
  assert.equal(mined.sync.relaySkipped, 1);
  assert.equal(mined.sync.relayAdded, 0);
  assert.deepEqual(mined.blocks.at(-1).transactions, [payment]);
  assert.equal(loadChain(b).balance(recipient.address), 7 * UNIT);
  assert.deepEqual(await mined.get('/pending?tip=' + mined.tip), []);
  assert.deepEqual(await pendingOnDisk(b), []);
  await sender.stop();

  const updated = await launch(a, ['--pool', '--relay', '--delta', '--pull', String(mined.port)]);
  assert.equal(updated.tip, mined.tip);
  assert.equal(updated.sync.receivedBlocks, 1);
  assert.equal(updated.sync.reorg.removed, 1);
  assert.equal(updated.pending, 0);
  assert.deepEqual(await pendingOnDisk(a), []);
});

test('pending relay requires explicit opt-in on each end and accepts only a read against the current tip', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet();
  const chain = new Chain();
  chain.mine(payer.address);
  const payment = chain.payment(payer, recipient.address, UNIT);
  await writeFile(a, JSON.stringify(chain.snapshot()));
  await writeFile(a + '.qtx', JSON.stringify(payment));
  await launch(b, ['--init', '--relay'], true);
  const local = await launch(a, ['--pool', '--tx', a + '.qtx']);
  const route = '/pending?tip=' + chain.tip;
  async function refuse(peer, url, status, method = 'GET') {
    const response = await fetch('http://127.0.0.1:' + peer.port + url, {
      method, headers: { Connection: 'close' }, signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), {});
  }
  assert.equal(local.relay, false);
  await refuse(local, route, 404);
  await local.stop();
  const enabled = await launch(a, ['--pool', '--relay']);
  await refuse(enabled, '/pending?tip=' + GENESIS.hash, 409);
  await refuse(enabled, '/pending?tip=bad', 409);
  await refuse(enabled, route, 405, 'POST');
  await refuse(enabled, route, 405, 'PUT');
  assert.deepEqual(await enabled.get(route), [payment]);

  const receiver = await launch(b, ['--init', '--pool', '--delta', '--pull', String(enabled.port)]);
  assert.equal(receiver.tip, enabled.tip);
  assert.equal(receiver.pending, 0);
  assert.deepEqual(await pendingOnDisk(b), []);
});

test('delta reorg restores a detached payment to disk for mining on a later independent restart', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet(), miner = createWallet();
  const old = new Chain();
  old.mine(payer.address);
  const winner = Chain.fromSnapshot(old.snapshot());
  const payment = old.payment(payer, recipient.address, 3 * UNIT);
  old.mine(miner.address, [payment]);
  winner.mine(miner.address);
  winner.mine(miner.address);
  await writeFile(a, JSON.stringify(winner.snapshot()));
  await writeFile(b, JSON.stringify(old.snapshot()));
  const upstream = await launch(a);
  const adopted = await launch(b, ['--pool', '--delta', '--pull', String(upstream.port)]);
  assert.equal(adopted.tip, winner.tip);
  assert.equal(adopted.sync.receivedBlocks, 2);
  assert.deepEqual(adopted.sync.reorg, { added: 1, removed: 0, skipped: 0 });
  assert.equal(adopted.pending, 1);
  assert.deepEqual(await pendingOnDisk(b), [payment]);
  assert.equal(loadChain(b).balance(recipient.address), 0);
  await upstream.stop();
  await adopted.stop();

  const mined = await launch(b, ['--pool', '--mine', miner.address]);
  assert.equal(mined.blocks.at(-1).previous, winner.tip);
  assert.deepEqual(mined.blocks.at(-1).transactions, [payment]);
  assert.equal(loadChain(b).balance(recipient.address), 3 * UNIT);
  assert.deepEqual(await pendingOnDisk(b), []);
});

test('delta reorg excludes a detached payment conflicting with the winning fork', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet(), miner = createWallet();
  const old = new Chain();
  old.mine(payer.address);
  const winner = Chain.fromSnapshot(old.snapshot());
  old.mine(miner.address, [old.payment(payer, recipient.address, 3 * UNIT)]);
  winner.mine(miner.address, [winner.payment(payer, recipient.address, 7 * UNIT)]);
  winner.mine(miner.address);
  await writeFile(a, JSON.stringify(winner.snapshot()));
  await writeFile(b, JSON.stringify(old.snapshot()));
  const upstream = await launch(a);
  const adopted = await launch(b, ['--pool', '--delta', '--pull', String(upstream.port)]);
  assert.equal(adopted.tip, winner.tip);
  assert.deepEqual(adopted.sync.reorg, { added: 0, removed: 0, skipped: 1 });
  assert.equal(adopted.pending, 0);
  assert.equal(loadChain(b).balance(recipient.address), 7 * UNIT);
  assert.deepEqual(await pendingOnDisk(b), []);
});

test('malformed pending response leaves the verified chain extension and cached local payment intact', async t => {
  const { launch, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet();
  const chain = new Chain();
  chain.mine(payer.address);
  await writeFile(b, JSON.stringify(chain.snapshot()));
  const payment = chain.payment(payer, recipient.address, UNIT);
  await writeFile(b + '.qtx', JSON.stringify(payment));
  const queued = await launch(b, ['--pool', '--tx', b + '.qtx']);
  await queued.stop();

  chain.mine(recipient.address);
  const routes = [];
  const port = await source(t, (req, res) => {
    routes.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/blocks' ? chain.snapshot() : { entries: [payment] }));
  });
  const updated = await launch(b, ['--pool', '--relay', '--pull', String(port)]);
  assert.deepEqual(routes, ['/blocks', '/pending?tip=' + chain.tip]);
  assert.equal(updated.sync.relayFailures, 1);
  assert.equal(updated.sync.relayAdded, 0);
  assert.equal(loadChain(b).tip, chain.tip);
  assert.equal(updated.pending, 1);
  assert.deepEqual(await pendingOnDisk(b), [payment]);
});

test('mixed pending response keeps local priority and imports only the valid nonconflicting payment', async t => {
  const { launch, b } = await fixture(t);
  const alice = createWallet(), bob = createWallet(), carol = createWallet();
  const chain = new Chain();
  chain.mine(alice.address);
  chain.mine(bob.address);
  const local = chain.payment(alice, carol.address, UNIT);
  const conflict = chain.payment(alice, bob.address, UNIT);
  const remote = chain.payment(bob, carol.address, UNIT);
  await writeFile(b + '.qtx', JSON.stringify(local));
  const entries = [null, conflict, { ...remote, signature: '' }, remote, remote];
  const port = await source(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/blocks' ? chain.snapshot() : entries));
  });
  const node = await launch(b, ['--init', '--pool', '--relay', '--tx', b + '.qtx', '--pull', String(port)]);
  assert.equal(node.sync.relayFailures, 0);
  assert.equal(node.sync.relayAdded, 1);
  assert.equal(node.sync.relaySkipped, 4);
  assert.deepEqual(await node.get('/pending?tip=' + chain.tip), [local, remote]);
  assert.deepEqual(await pendingOnDisk(b), [local, remote]);
  assert.equal(loadChain(b).balance(carol.address), 0);
});

test('a live follower switches sources, persists a new payment without a new block, then clears it on confirmation', async t => {
  const { launch, a, b } = await fixture(t);
  const payer = createWallet(), recipient = createWallet(), miner = createWallet();
  const base = new Chain();
  base.mine(payer.address);
  const payment = base.payment(payer, recipient.address, UNIT);
  await writeFile(a, JSON.stringify(base.snapshot()));
  const first = await launch(a, ['--pool', '--relay']);
  const other = a + '.second';
  await writeFile(other, JSON.stringify(base.snapshot()));
  await writeFile(other + '.qtx', JSON.stringify(payment));
  const second = await launch(other, ['--pool', '--relay']);
  const follower = await launch(b, ['--init', '--pool', '--relay', '--pull', String(first.port),
    '--pull', String(second.port), '--delta', '--follow']);
  assert.equal(follower.sync.validSources, 2);
  assert.deepEqual(await pendingOnDisk(b), []);
  await first.stop();
  await second.stop();
  const atPort = ['--port', String(second.port), '--pool', '--relay'];
  const updated = await launch(other, [...atPort, '--tx', other + '.qtx']);
  async function until(predicate) {
    const end = Date.now() + 16000;
    while (Date.now() < end) {
      const info = await follower.get('/status');
      if (predicate(info)) return info;
      await delay(100);
    }
    assert.fail('follower did not catch up');
  }
  const imported = await until(s => s.pending === 1);
  assert.equal(imported.sync.failedSources, 1);
  assert.equal(imported.sync.validSources, 1);
  assert.equal(imported.sync.receivedBlocks, 0);
  assert.equal(imported.tip, first.tip);
  assert.deepEqual(await pendingOnDisk(b), [payment]);
  await updated.stop();
  const mined = await launch(other, [...atPort, '--mine', miner.address]);
  const caughtUp = await until(s => s.tip === mined.tip);
  assert.equal(caughtUp.sync.receivedBlocks, 1);
  assert.equal(caughtUp.pending, 0);
  assert.equal(loadChain(b).balance(recipient.address), UNIT);
  assert.deepEqual(await pendingOnDisk(b), []);
});
