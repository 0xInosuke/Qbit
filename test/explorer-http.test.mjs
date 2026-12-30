import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Chain, formatAmount, txid } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';
import { saveChain } from '../store.mjs';
import { explorerServer } from '../explorer.mjs';
import example from '../example.json' with { type: 'json' };

async function start(t, options) {
  const server = explorerServer(options);
  t.after(() => { if (server.listening) server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = async path => {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const view = (params = {}) => get('/api/view' + (Object.keys(params).length
    ? '?' + new URLSearchParams(params) : ''));
  const headers = { Origin: base, 'Content-Type': 'application/json', 'X-Qbit': '1' };
  const post = async (action, customHeaders = headers) => {
    const response = await fetch(base + '/api/mining', {
      method: 'POST', headers: customHeaders, body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer();
    return response.status;
  };
  return { base, get, view, post, headers, server };
}

test('raw inspector serves only verified records from the requested block', async t => {
  const { base, get, view } = await start(t, { auto:false });
  const blocks = await get('/api/ledger');
  const block = blocks.find(b => b.transactions.length);
  const tx = block.transactions[0], id = txid(tx);
  const path = '/api/raw/' + block.hash;
  assert.deepEqual(await get(path), block);
  assert.deepEqual(await get(path + '/' + id), tx);
  for (const q of [id, block.hash]) {
    assert.doesNotMatch(JSON.stringify(await view({ q })), /publicKey|signature|privateKey/);
  }
  for (const key of [blocks[0].hash + '/' + id, '0'.repeat(64)]) {
    const response = await fetch(base + '/api/raw/' + key);
    assert.equal(response.status, 404);
    assert.doesNotMatch(await response.text(), /publicKey|signature/);
  }
});

async function waitFor(view, accept) {
  const deadline = Date.now() + 5000;
  do {
    const current = await view();
    if (accept(current.info)) return current;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for a fresh explorer view');
}

test('explorer serves its own UI and returns consistent block, payment and address details', async t => {
  const { base, get, view } = await start(t, { auto: false });
  for (const [path, type] of [['/', /text\/html/], ['/app.js', /javascript/],
    ['/style.css', /text\/css/], ['/chain.svg', /image\/svg\+xml/]]) {
    const asset = await fetch(base + path);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get('content-type'), type);
    assert.ok((await asset.text()).length > 0);
  }
  const summary = await view();
  assert.equal(summary.type, 'overview');
  assert.equal(summary.info.mode, 'demo');
  assert.equal(summary.info.auto, false);
  assert.equal(summary.info.intervalMs, 10_000);
  assert.doesNotMatch(JSON.stringify(summary), /privateKey|publicKey|signature/);
  const ledger = await get('/api/ledger');
  assert.doesNotMatch(JSON.stringify(ledger), /privateKey|PRIVATE KEY/);
  const chain = Chain.fromSnapshot(ledger);
  assert.equal(summary.info.tip, chain.tip);
  assert.equal(summary.info.height, chain.height);
  assert.equal(summary.info.supply, formatAmount(chain.supply));
  assert.equal(summary.blocks[0].hash, chain.tip);
  const tx = summary.transactions[0];
  const block = await view({ q: '#' + tx.height });
  assert.equal(block.type, 'block');
  assert.ok(block.item.txids.includes(tx.id));
  assert.deepEqual((await view({ q: tx.blockHash })).item, block.item);
  const payment = await view({ q: tx.id.toUpperCase() });
  assert.equal(payment.type, 'transaction');
  assert.equal(payment.item.id, tx.id);
  const account = await view({ q: tx.from });
  assert.equal(account.type, 'address');
  assert.equal(account.item.balance, formatAmount(chain.balance(tx.from)));
  assert.ok(account.item.transactions.some(row => row.id === tx.id));
  const missing = await view({ q: 'f'.repeat(64) });
  assert.equal(missing.type, 'missing');
  assert.equal(missing.info.tip, chain.tip);
});

test('explorer pages match the exported ledger in descending order', async t => {
  const { get, view, post } = await start(t, { auto: false });
  // Cross the 12-row boundary for both collections.
  for (let i = 0; i < 8; ++i) assert.equal(await post('mine'), 200);
  const ledger = await get('/api/ledger');
  const hashes = ledger.map(b => b.hash).reverse();
  const ids = ledger.flatMap(b => b.transactions.map(txid)).reverse();
  for (const [list, expected, key] of [['blocks', hashes, 'hash'], ['transactions', ids, 'id']]) {
    const page = await view({ list, page: 1 });
    assert.equal(page.type, list);
    assert.equal(page.page, 1);
    assert.equal(page.total, expected.length);
    assert.equal(page.pages, 2);
    const second = await view({ list, page: 2 });
    assert.equal(second.page, 2);
    assert.deepEqual([...page.rows, ...second.rows].map(row => row[key]), expected);
    assert.equal(page.info.txCount, ids.length);

    for (const [requested, expectedPage] of [
      [0, page], [-1, page], [2.5, page], ['abc', page], [page.pages + 1, second],
    ]) {
      const result = await view({ list, page: requested });
      const context = `${list} page=${requested}`;
      assert.equal(result.page, expectedPage.page, context);
      assert.deepEqual(result.rows, expectedPage.rows, context);
      assert.equal(result.total, expectedPage.total, context);
      assert.equal(result.pages, expectedPage.pages, context);
    }
  }
});

test('explorer rejects untrusted origins, hosts and incomplete mining requests without advancing', async t => {
  const { base, view, post, headers } = await start(t, { auto: false });
  const before = await view();
  const status = await new Promise((resolve, reject) => {
    const req = httpGet(base + '/api/view', { headers: { Host: 'example.invalid' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
  });
  assert.equal(status, 403);
  assert.equal(await post('mine', { 'Content-Type': 'application/json' }), 403);
  assert.equal(await post('mine', { ...headers, Origin: 'https://example.invalid' }), 403);
  assert.equal(await post('mine', { ...headers, 'Content-Type': 'text/plain' }), 403);
  assert.equal(await post('not-an-action'), 400);
  const after = await view();
  assert.equal(after.info.tip, before.info.tip);
  assert.equal(after.info.auto, false);
});

test('automatic mining advances the live view, pauses, allows one manual block and resumes', async t => {
  const intervalMs = 300;
  const { get, view, post } = await start(t, { intervalMs, auto: false });
  const initial = await view();
  assert.equal(initial.info.auto, false);
  assert.equal(initial.info.nextAt, null);
  assert.equal(initial.info.intervalMs, intervalMs);
  assert.equal(await post('resume'), 200);
  const active = await view();
  assert.equal(active.info.auto, true);
  assert.ok(active.info.nextAt);
  const mined = await waitFor(view, info => info.height > initial.info.height);
  assert.notEqual(mined.info.tip, initial.info.tip);
  assert.equal(mined.blocks[0].hash, mined.info.tip);
  assert.equal(await post('pause'), 200);
  const frozen = await view();
  assert.equal(frozen.info.auto, false);
  await delay(intervalMs * 2);
  assert.equal((await view()).info.tip, frozen.info.tip);
  assert.equal(await post('mine'), 200);
  const manual = await view();
  assert.equal(manual.info.auto, false);
  assert.equal(manual.info.height, frozen.info.height + 1);
  assert.equal(manual.blocks[0].previous, frozen.info.tip);
  assert.equal(Chain.fromSnapshot(await get('/api/ledger')).tip, manual.info.tip);
  assert.equal(await post('resume'), 200);
  const resumed = await waitFor(view, info => info.height > manual.info.height);
  assert.equal(resumed.info.auto, true);
  assert.ok(resumed.info.txCount > manual.info.txCount);
});

test('a restarted explorer restores the verified checkpoint without reusing the old signing wallets', async t => {
  const dataDir = mkdtempSync(join(process.cwd(), '.qbit-store-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const first = await start(t, { dataDir, auto: false });
  assert.equal(await first.post('mine'), 200);
  const before = await first.view();
  const snapshot = await first.get('/api/ledger');
  await first.server[Symbol.asyncDispose]();
  const stored = readFileSync(join(dataDir, 'qbit-explorer.json'), 'utf8');
  assert.deepEqual(JSON.parse(stored), snapshot);
  assert.doesNotMatch(stored, /privateKey|PRIVATE KEY/);
  const second = await start(t, { dataDir, auto: false });
  const after = await second.view();
  assert.equal(after.info.tip, before.info.tip);
  assert.deepEqual(after.transactions, before.transactions);
  assert.notDeepEqual(after.info.labels, before.info.labels);
  assert.equal(await second.post('mine'), 200);
  assert.equal((await second.view()).blocks[0].previous, before.info.tip);
});

test('ledger mode denies mining, holds the last good tip on corruption and follows a verified replacement', async t => {
  const dir = mkdtempSync(join(process.cwd(), '.qbit-store-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'public.json');
  const chain = Chain.fromSnapshot(example);
  saveChain(ledger, chain);
  const original = readFileSync(ledger);
  const { get, view, post } = await start(t, { ledger });
  const first = await view();
  assert.equal(first.info.mode, 'ledger');
  assert.equal(first.info.auto, false);
  assert.equal(first.info.tip, chain.tip);
  for (const action of ['mine', 'resume', 'pause']) assert.equal(await post(action), 403);
  assert.deepEqual(readFileSync(ledger), original);
  const corrupted = chain.snapshot();
  corrupted[1].reward++;
  writeFileSync(ledger, JSON.stringify(corrupted));
  const stale = await waitFor(view, info => info.warning);
  assert.equal(stale.info.tip, chain.tip);
  assert.equal(JSON.stringify(stale).includes(ledger), false);
  const miner = createWallet().address;
  chain.mine(miner);
  saveChain(ledger, chain);
  const fresh = await waitFor(view, info => info.tip === chain.tip);
  assert.ok(!fresh.info.warning);
  assert.equal(fresh.blocks[0].height, chain.height);
  assert.equal((await view({ q: miner })).item.balance, formatAmount(chain.balance(miner)));
  assert.deepEqual(await get('/api/ledger'), chain.snapshot());
});

test('idle demo defers mining until a viewer returns and never mines catch-up blocks', async t => {
  const { get, view } = await start(t, { idleMs: 100, intervalMs: 350 });
  const first = await view();
  await delay(800);
  assert.equal((await get('/api/ledger')).at(-1).hash, first.info.tip);
  const active = await view();
  assert.equal(active.info.tip, first.info.tip);
  assert.ok(active.info.nextAt > active.info.now);
  const resumed = await waitFor(view, info => info.height > first.info.height);
  assert.equal(resumed.info.height, first.info.height+1);
});

test('private preview accepts its exact origin and rejects lookalikes and missing origins', async t => {
  const { headers, post, view } = await start(t, { previewHost:'explorer.test', auto:false });
  const startHeight = (await view()).info.height;
  const { Origin, ...withoutOrigin } = headers;
  assert.equal(await post('mine',withoutOrigin),403);
  assert.equal(await post('mine',{...headers,Origin:'https://explorer.test.example'}),403);
  assert.equal(await post('mine',{...headers,Origin:'https://explorer.test'}),200);
  assert.equal((await view()).info.height,startHeight+1);
});
