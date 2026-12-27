import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { createReader } from '../native/rpc.mjs';
import { checkCookieRefusals, checkInvalidReplies, rpcFixture } from '../test-support/rpc-fixture.mjs';

const hash = 'ab'.repeat(32);
const moduleURL = new URL('../native/rpc.mjs', import.meta.url).href;

async function fixture(t) {
  const lab = await rpcFixture(t, body => body.params);
  const rpc = createReader({ datadir: lab.datadir, port: lab.port });
  return { ...lab, rpc };
}

test('native RPC authenticates all nine exact reads and picks up a rotated cookie', async t => {
  const { state, port, rotateCookie, rpc } = await fixture(t);
  const calls = [
    ['getnetworkinfo'], ['getblockchaininfo'], ['getblockhash', 0], ['getblock', hash, 2],
    ['getpeerinfo'], ['help', 'getnewqbitaddress'], ['getmempoolinfo'], ['getrawmempool', false, true],
    ['getrawtransaction', hash, true],
  ];
  for (const [i, [method, ...params]] of calls.entries()) {
    if (i === 4) rotateCookie('\n');
    assert.deepEqual(await rpc(method, ...params), params);
    assert.deepEqual(state.requests[i], {
      method: 'POST', path: '/', host: '127.0.0.1:' + port,
      body: { jsonrpc: '2.0', id: i + 1, method, params },
    });
  }
  assert.equal(rpc.wallet, undefined);
});

test('native RPC rejects unsafe options and HTTP debugging before use', () => {
  const base = { datadir: '/data', port: 18443 };
  for (const datadir of ['', '/', '../tmp', '//tmp/x', '/tmp/.', '/tmp/../data', '/data\n', '/data\0', '/data\\root']) {
    assert.throws(() => createReader({ ...base, datadir }));
  }
  for (const options of [
    null, {}, ...['18443', 0, -1, 1.5, 65536].map(port => ({ ...base, port })),
    { ...base, host: '127.0.0.1' }, { ...base, path: '/wallet/w' }, { ...base, get port() { return 18443; } },
  ]) {
    assert.throws(() => createReader(options));
  }
  const probe = 'import { createReader } from ' + JSON.stringify(moduleURL) + ';' +
    'try { createReader({ datadir: "/data", port: 18443 }); process.exitCode = 1; } catch {}';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, NODE_DEBUG: 'http' }, timeout: 10_000,
  });
  assert.equal(child.status, 0);
});

test('native RPC rejects writes, aliases and additional parameters before network use', async t => {
  const { rpc, state } = await fixture(t);
  for (const args of [
    ['stop'], ['sendrawtransaction', hash], ['getwalletinfo'], ['toString'], ['getpeerinfo', null],
    ['getblockhash', -1], ['getblockhash', '0'], ['getblockhash', 1.5], ['getblockhash', 2 ** 31],
    ['getblock', hash, 1], ['getblock', hash + '0', 2], ['getblock', [hash], 2], ['help', 'getnewaddress'],
    ['getrawmempool'], ['getrawmempool', 0, true], ['getrawmempool', false, true, true],
    ['getrawtransaction', hash.toUpperCase(), true], ['getrawtransaction', hash, 1],
    ['getrawtransaction', hash, true, hash], [{ toJSON: () => 'getnetworkinfo' }],
  ]) {
    await assert.rejects(rpc(...args), /validation/);
  }
  assert.equal(state.requests.length, 0);
});

test('native RPC refuses malformed, writable, linked or replaced cookie paths', async t => {
  const lab = await fixture(t);
  await checkCookieRefusals(lab, () => assert.rejects(lab.rpc('getpeerinfo'), {
    message: 'Local RPC unavailable',
  }));
});

test('native RPC refuses redirects, malformed envelopes, invalid bytes and oversized streams', async t => {
  const { state, rpc } = await fixture(t);
  await checkInvalidReplies(state, () => rpc('getnetworkinfo'), {
    label: 'Local RPC', limit: 16 * 1024 * 1024, code: -5, redirect: '/other',
  });
});

test('native RPC ignores configured environment proxies for loopback reads', async t => {
  const { state, datadir, port } = await fixture(t);
  const script = 'import { createReader } from ' + JSON.stringify(moduleURL) + ';' +
    'await createReader(' + JSON.stringify({ datadir, port }) + ')("getpeerinfo")';
  const proxy = 'http://127.0.0.1:1';
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '', HTTP_PROXY: proxy, http_proxy: proxy },
    timeout: 10_000,
  });
  assert.equal(state.requests.length, 1);
});
