import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildDelta } from '../sync.mjs';
import { Chain } from '../chain.mjs';
import { loadChain, saveChain } from '../store.mjs';
import { createWallet } from '../wallet.mjs';

async function pullOnce(file, port, args = [], rejectStartup = false) {
  const cli = fileURLToPath(new URL('../peer.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, '--file', file, '--port', '0', '--pull', String(port), ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
  try {
    const [line] = await Promise.race([once(output, 'line'), closed.then(() => [null])]);
    if (rejectStartup) {
      assert.equal(line, null);
      assert.match(stderr, /Node startup failed/);
      return;
    }
    assert.ok(line, 'peer exited before startup: ' + stderr);
    const status = JSON.parse(line);
    const response = await fetch('http://127.0.0.1:' + status.port + '/blocks', {
      signal: AbortSignal.timeout(4000), headers: { Connection: 'close' },
    });
    assert.equal(response.status, 200);
    return { status, blocks: await response.json() };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const exit = await closed;
    clearTimeout(timeout);
    assert.deepEqual(exit, [rejectStartup ? 1 : 0, null], stderr);
  }
}

test('peer pull persists a shorter higher-work fork and refuses the longer weaker fork on restart', async t => {
  const miner = createWallet().address;
  const heavy = new Chain();
  for (let i = 0; i < 4; ++i) heavy.mine(miner);
  const light = Chain.fromSnapshot(heavy.snapshot());
  for (let i = 0; i < 7; ++i) heavy.mine(miner, [], 1000 + 5 * i);
  for (let i = 0; i < 8; ++i) light.mine(miner, [], 1000 + 20 * i);
  assert.ok(heavy.height < light.height && heavy.work > light.work);

  const dir = await mkdtemp(join(process.cwd(), '.qbit-work-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'ledger.json');
  saveChain(file, light);
  let upstream = heavy;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(upstream.snapshot()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  for (const candidate of [heavy, light]) {
    upstream = candidate;
    const { status, blocks } = await pullOnce(file, server.address().port);
    assert.equal(status.height, heavy.height);
    assert.equal(status.tip, heavy.tip);
    assert.equal(status.work, String(heavy.work));
    assert.equal(status.nextBits, heavy.nextBits);
    assert.deepEqual(blocks, heavy.snapshot());
    assert.deepEqual(loadChain(file).snapshot(), heavy.snapshot());
  }
  assert.deepEqual(requests, [['GET', '/blocks'], ['GET', '/blocks']]);
});

async function source(t, handle) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    handle(req.url, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

async function ledger(t, chain) {
  const dir = await mkdtemp(join(process.cwd(), '.qbit-work-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  saveChain(file, chain);
  return file;
}

const serveDelta = chain => (url, res) => {
  assert.match(url, /^\/sync\?have=/);
  res.end(JSON.stringify(buildDelta(chain, url.slice('/sync?have='.length))));
};

test('incremental pull receives exactly the missing suffix and zero blocks when caught up', async t => {
  const live = new Chain();
  const miner = createWallet().address;
  for (let i = 0; i < 12; ++i) live.mine(miner, [], 1000 + i * 10);
  const file = await ledger(t, live);
  const port = await source(t, serveDelta(live));
  live.mine(miner, [], 1120);
  for (const expected of [1, 0]) {
    const { status } = await pullOnce(file, port, ['--delta']);
    assert.equal(status.sync.mode, 'delta');
    assert.equal(status.sync.receivedBlocks, expected);
    assert.equal(status.tip, live.tip);
    assert.equal(loadChain(file).tip, live.tip);
  }
});

test('legacy fallback is specific to HTTP 404, invalid responses leave the current ledger intact', async t => {
  const remote = new Chain();
  const file = await ledger(t, remote);
  const initial = remote.tip;
  remote.mine(createWallet().address);
  const requests = [];
  let legacy = false;
  const port = await source(t, (url, res) => {
    requests.push(url);
    if (url === '/blocks') return res.end(JSON.stringify(remote.snapshot()));
    if (legacy) return res.writeHead(404).end('{}');
    const bad = buildDelta(remote, url.slice('/sync?have='.length));
    bad.blocks[0].nonce++;
    res.end(JSON.stringify(bad));
  });
  await pullOnce(file, port, ['--delta'], true);
  assert.equal(requests.length, 1);
  assert.equal(loadChain(file).tip, initial);
  legacy = true;
  const { status } = await pullOnce(file, port, ['--delta']);
  assert.equal(requests.length, 3);
  assert.equal(requests[2], '/blocks');
  assert.equal(status.sync.mode, 'full');
  assert.equal(status.sync.receivedBlocks, 2);
  assert.equal(status.tip, remote.tip);
});

test('multiple sources skip bad data and pick the highest-work verified branch regardless of order', async t => {
  const self = new Chain();
  const miner = createWallet().address;
  for (let i = 0; i < 4; ++i) self.mine(miner);
  const heavy = Chain.fromSnapshot(self.snapshot()), light = Chain.fromSnapshot(self.snapshot());
  for (let i = 0; i < 7; ++i) heavy.mine(miner, [], 1000 + i * 5);
  for (let i = 0; i < 8; ++i) light.mine(miner, [], 1000 + i * 20);
  const h = await source(t, serveDelta(heavy));
  const l = await source(t, serveDelta(light));
  const bad = await source(t, (_, res) => res.end('{"tip":"unverified","blocks":[]}'));
  for (const [first, last] of [[h,l],[l,h]]) {
    const file = await ledger(t, self);
    const { status } = await pullOnce(file, first, ['--pull', String(bad), '--pull', String(last), '--delta']);
    assert.equal(status.sync.validSources, 2);
    assert.equal(status.sync.failedSources, 1);
    assert.equal(status.sync.receivedBlocks, 15);
    assert.equal(status.height, 11);
    assert.equal(loadChain(file).tip, heavy.tip);
  }
});

test('a tied divergent branch cannot contribute pending payments', async t => {
  const local = new Chain(), other = new Chain();
  local.mine(createWallet().address);
  other.mine(createWallet().address);
  const file = await ledger(t, local);
  const requests = [];
  const port = await source(t, (url, res) => {
    requests.push(url);
    if (url.startsWith('/pending')) return res.end('[]');
    serveDelta(other)(url, res);
  });
  const { status } = await pullOnce(file, port, ['--delta', '--relay', '--pool']);
  assert.equal(requests.length, 1);
  assert.equal(status.tip, local.tip);
  assert.equal(status.sync.relayAdded, 0);
});
