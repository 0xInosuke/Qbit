import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import { startExplorer } from '../native/server.mjs';
import { openReadTransport } from '../shared/rpc-transport.mjs';
import { rpcFixture } from '../test-support/rpc-fixture.mjs';
import { startWallet } from '../wallet/server.mjs';

test('the shared transport rejects invalid routes and private descriptors before connecting', async t => {
  const { datadir, port, state } = await rpcFixture(t);
  for (const args of [
    ['relative', port], [datadir, 0], [datadir, '80'], [datadir, port, '../second'], [datadir, port, null],
  ]) {
    assert.throws(() => openReadTransport(...args), /validation/);
  }
  const node = openReadTransport(datadir, port);
  const wallet = openReadTransport(datadir, port, 'receiver');
  for (const read of [node, wallet]) {
    await assert.rejects(read('sendqbit'), /validation/);
    await assert.rejects(read('listdescriptors', true), /validation/);
    await assert.rejects(read('listdescriptors', false, true), /validation/);
  }
  await assert.rejects(node('getwalletinfo'), /validation/);
  await assert.rejects(wallet('getnetworkinfo'), /validation/);
  assert.deepEqual(state.requests, []);
});

function get(url, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers, agent: false, signal: AbortSignal.timeout(5000) }, res => {
      res.on('error', reject);
      res.on('end', () => resolve(res));
      res.resume();
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('viewer servers keep separate origins and wallet-only protections on the shared listener code', async t => {
  let calls = 0;
  async function unavailable() {
    calls++;
    throw new Error('Offline');
  }
  const explorer = await startExplorer({ rpc: unavailable, port: 0 });
  t.after(explorer.close);
  const wallet = await startWallet({ rpc: unavailable, wallet: unavailable });
  t.after(wallet.close);

  const home = await get(wallet.url);
  assert.equal(home.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal((await get(explorer.url)).headers['cross-origin-opener-policy'], undefined);
  for (const [app, other] of [[wallet, explorer], [explorer, wallet]]) {
    const foreign = await get(app.url + '/api', { Origin: other.url });
    assert.equal(foreign.statusCode, 403);
    assert.equal(foreign.headers['cache-control'], 'no-store');
    assert.equal((await get(app.url + '/shared/rpc-transport.mjs')).statusCode, 404);
  }
  for (const headers of [{ 'Content-Length': '1' }, { 'Transfer-Encoding': 'chunked' }]) {
    assert.equal((await get(wallet.url + '/api', headers, 'x')).statusCode, 405);
  }
  assert.equal(calls, 0);
});
