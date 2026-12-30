import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Chain, GENESIS, UNIT } from '../chain.mjs';
import { localServer } from '../server.mjs';

test('published example remains replayable, including the fixed genesis checkpoint', () => {
  const chain = new Chain();
  chain.sync(JSON.parse(readFileSync(new URL('../example.json', import.meta.url))));
  assert.equal(GENESIS.hash, 'f67c41908e844e1db606046c7a95b5683a68fe2ecca76ae4867a077a579936bb');
  assert.equal(chain.height, 2);
  assert.equal(chain.supply, 100 * UNIT);
  assert.equal(chain.verify(), true);
});

test('shared process resources are read-only, same-origin and separate from ledger data', async t => {
  const server = localServer();
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const url = base + '/api/resources';
  const snapshot = async path => (await fetch(base + path)).text();
  const state = await snapshot('/api/state');
  const ledger = await snapshot('/api/export/A');
  const response = await fetch(url, { headers: { Origin: base } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data).sort(), ['cpuSeconds', 'rssMiB', 'uptimeSeconds']);
  for (const value of Object.values(data)) assert.ok(Number.isFinite(value) && value >= 0);
  assert.equal((await fetch(url, { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST' })).status, 404);
  assert.equal(await snapshot('/api/state'), state);
  assert.equal(await snapshot('/api/export/A'), ledger);
});

test('local API keeps keys private and exports a replayable chain', async t => {
  const server = localServer();
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async path => (await fetch(base + path)).json();
  const headers = { 'Content-Type': 'application/json', 'X-Qbit': '1' };
  const send = { node: 'A', action: 'send', from: 'Alice', to: 'Bob', amount: '0.00000001', miner: 'Carol' };
  const post = (data, h = headers) => fetch(base + '/api/action', {
    method: 'POST', headers: h, body: JSON.stringify(data),
  });
  const initial = await get('/api/state');
  for (const wallet of initial.wallets) assert.deepEqual(Object.keys(wallet), ['name', 'address']);
  assert.deepEqual(initial.nodes[0].balances, ['50', '0', '0']);
  assert.equal((await post(send, {})).status, 403);
  assert.equal((await post({ node: 'A', action: 'verify' },
    { 'Content-Type': 'application/json', 'X-QChain': '1' })).status, 200);
  assert.equal((await post(send, { ...headers, Origin: 'https://example.org' })).status, 403);
  for (const bad of [{ amount: '51' }, { amount: 1 }, { miner: 'unknown' }, { to: 'Alice' }]) {
    assert.equal((await post({ ...send, ...bad })).status, 400);
  }
  assert.deepEqual(await get('/api/state'), initial);
  const after = await (await post(send)).json();
  assert.deepEqual(after.nodes[0].balances, ['49.99999999', '0.00000001', '50']);
  assert.equal(after.nodes[1].height, 0);
  const [a,b] = (await (await post({node:'B',action:'sync'})).json()).nodes;
  assert.equal(a.tip, b.tip);
  assert.deepEqual(a.balances, b.balances);
  const download = await fetch(base + '/api/export/B');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="qbit-B.json"');
  const raw = await download.json();
  assert.doesNotMatch(JSON.stringify(raw), /privateKey|PRIVATE KEY/);
  const fresh = new Chain();
  fresh.sync(raw);
  assert.equal(fresh.balance(initial.wallets[1].address), 1);
  assert.equal(fresh.tip, b.tip);
  assert.equal((await post({node:'B',action:'verify'})).status, 200);
});

test('demo queues a signed payment without immediate settlement and reconciles competing spends on sync', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  const payment = { action: 'queue', node: 'A', from: 'Alice', to: 'Bob', amount: '12.5' };
  lab.act({ action: 'sync', node: 'B' });
  const [initial] = lab.act(payment).nodes;
  assert.equal(initial.pending.length, 1);
  assert.equal(initial.height, 1);
  assert.equal(initial.work, '4096');
  assert.deepEqual(initial.balances, ['50', '0', '0']);
  assert.throws(() => lab.act(payment), /Insufficient funds/);
  lab.act({ ...payment, node: 'B', to: 'Carol' });
  const [a] = lab.act({ action: 'mine', node: 'A', miner: 'Carol' }).nodes;
  assert.equal(a.pending.length, 0);
  assert.equal(a.blocks[0].transfers[0].txid, initial.pending[0].txid);
  assert.equal(a.blocks[0].bits, 12);
  assert.deepEqual(a.balances, ['37.5', '12.5', '50']);
  const [, b] = lab.act({ action: 'sync', node: 'B' }).nodes;
  assert.equal(b.pending.length, 0);
  assert.equal(b.tip, a.tip);
  assert.deepEqual(b.balances, a.balances);
});

test('demo relays only after tip agreement, verifies independently, then syncs one confirmation', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  const [a] = lab.act({ action: 'queue', node: 'A', from: 'Alice', to: 'Bob', amount: '7' }).nodes;
  const relay = { action: 'relay', node: 'B', source: 'A' };
  // B and C are both at genesis. An automatic pull may contact C, but it
  // must not import A's transfer until B has verified the funding block.
  const auto = lab.act({ action: 'relay', node: 'B' });
  assert.equal(auto.receipt.remote, 'C');
  assert.equal(auto.receipt.added, 0);
  assert.equal(auto.nodes[1].pending.length, 0);
  assert.throws(() => lab.act(relay), /tip hashes/);
  const initial = lab.act({ action: 'sync', node: 'B' });
  assert.equal(initial.receipt.receivedBlocks, 1);
  assert.equal(initial.nodes[1].pending.length, 0);
  const propagated = lab.act(relay);
  assert.equal(propagated.receipt.added, 1);
  assert.deepEqual(propagated.nodes[1].pending, a.pending);
  assert.equal(propagated.nodes[1].height, 1);
  assert.equal(lab.act(relay).receipt.skipped, 1);
  lab.act({ action: 'mine', node: 'B', miner: 'Carol' });
  const settled = lab.act({ action: 'sync', node: 'A' });
  assert.equal(settled.receipt.receivedBlocks, 1);
  assert.equal(settled.receipt.removed, 1);
  assert.equal(settled.nodes[2].height, 0, 'C did not request a sync');
  for (const n of settled.nodes.slice(0, 2)) {
    assert.deepEqual(n.balances, ['43','7','50']);
    assert.equal(n.pending.length, 0);
    assert.equal(n.blocks[0].transfers[0].txid, a.pending[0].txid);
  }
});

test('demo requeues a signed transfer after a fork and allows a second confirmation', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  lab.act({ action: 'sync', node: 'B' });
  const [a] = lab.act({ action: 'send', node: 'A', from: 'Alice', to: 'Bob', amount: '2.5', miner:'Carol' }).nodes;
  for (let i = 0; i < 2; ++i) lab.act({ action: 'mine', node: 'B', miner: 'Carol' });
  const reorg = lab.act({ action: 'sync', node: 'A' });
  assert.equal(reorg.receipt.added, 1);
  assert.equal(reorg.receipt.receivedBlocks, 2);
  assert.deepEqual(reorg.nodes[0].pending, a.blocks[0].transfers);
  assert.equal(reorg.nodes[0].balances[1], '0');
  const [confirmed] = lab.act({ action: 'mine', node: 'A', miner: 'Carol' }).nodes;
  assert.equal(confirmed.balances[1], '2.5');
  assert.equal(confirmed.pending.length, 0);
});

test('third demo node catches up after a payment is relayed and mined during its isolation', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  const act = (node, action, more = {}) => lab.act({ node, action, ...more });
  assert.deepEqual(lab.state().nodes.map(n => [n.name,n.online]), [['A', true],['B', true],['C', true]]);
  act('B','sync');
  act('C','sync');
  const [, , before] = act('C','offline').nodes;
  assert.equal(before.online,false);
  assert.throws(() => act('C','sync'), /offline/);
  assert.throws(() => act('B','relay',{source:'C'}), /No source nodes are online/);
  act('A','queue',{from:'Alice',to:'Bob',amount:'7'});
  const received = act('B','relay');
  assert.equal(received.receipt.remote,'A');
  assert.equal(received.receipt.added, 1);
  act('B','mine',{miner:'Carol'});
  const { nodes:[a,b,c] } = act('A','sync');
  assert.equal(a.tip,b.tip);
  assert.equal(c.tip,before.tip);
  assert.deepEqual(c.balances,before.balances);
  assert.equal(c.pending.length,0);
  act('C','online');
  const joined = act('C','sync');
  assert.equal(joined.receipt.remote,'A');
  assert.equal(joined.receipt.receivedBlocks,1);
  for (const n of joined.nodes) {
    assert.equal(n.tip,a.tip);
    assert.deepEqual(n.balances,['43','7','50']);
    assert.equal(n.pending.length,0);
  }
  assert.equal(Chain.fromSnapshot(lab.snapshot('C')).tip, a.tip);
});

test('the demo respects disconnected forks and explicit source choice when more work is available elsewhere', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  const act = (node, action, more = {}) => lab.act({ node, action, ...more });
  act('C','sync');
  act('C','offline');
  act('C','mine',{miner:'Bob'});
  act('C','mine',{miner:'Bob'});
  assert.throws(() => act('B','sync',{source:'B'}), /different valid/);
  assert.throws(() => act('B','sync',{source:'D'}), /different valid/);
  assert.equal(act('B','sync').receipt.remote,'A');
  act('C','online');
  assert.throws(() => act('B','sync',{source:'A'}), /work/);
  const rejoined = act('B','sync');
  assert.equal(rejoined.receipt.remote,'C');
  assert.equal(rejoined.nodes[1].height,3);
  assert.deepEqual(rejoined.nodes[1].balances,['50','100','0']);
  act('C','offline');
  act('A','offline');
  assert.throws(() => act('B','sync'),/No source nodes are online/);
  assert.throws(() => act('B','relay'),/No source nodes are online/);
  assert.equal(act('C','verify').nodes[2].height,3);
});

test('same-tip demo peers contribute at most one copy of the same payment', async () => {
  const { createLab } = await import('../server.mjs');
  const lab = createLab();
  lab.act({ node:'B', action:'sync' });
  lab.act({ node:'C', action:'sync' });
  lab.act({ node:'A', action:'queue', from:'Alice', to:'Bob', amount:'7' });
  lab.act({ node:'B', action:'relay', source:'A' });
  const result = lab.act({ node:'C', action:'relay' });
  assert.equal(result.receipt.remote,'A and B');
  assert.equal(result.receipt.added,1);
  assert.equal(result.receipt.skipped,1);
  assert.equal(result.nodes[2].pending.length,1);
});
