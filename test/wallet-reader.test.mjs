import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { checkCookieRefusals, checkInvalidReplies, rpcFixture } from '../test-support/rpc-fixture.mjs';
import { createWalletReader } from '../wallet/rpc.mjs';

const history = ['listtransactions', '*', 101, 0, true];
const moduleURL = new URL('../wallet/rpc.mjs', import.meta.url).href;
const walletLimit = 2 * 1024 * 1024;

async function fixture(t) {
  const lab = await rpcFixture(t);
  const options = { datadir: lab.datadir, port: lab.port, name: '0_A-b' };
  return { ...lab, options, ...createWalletReader(options) };
}

test('wallet reader pins one loopback wallet, separates node reads and reopens the daemon cookie', async t => {
  const { state, options, rotateCookie, rpc, wallet } = await fixture(t);
  const host = '127.0.0.1:' + options.port;
  options.name = 'second';
  options.port = 1;
  options.datadir = '/missing';
  const calls = [['getwalletinfo'], ['getqbitbalance'], history];
  for (const [i, [method, ...params]] of calls.entries()) {
    rotateCookie(['', '\n', '\r\n'][i]);
    assert.deepEqual(await wallet(method, ...params), { method });
    assert.deepEqual(state.requests[i], {
      method: 'POST', host, path: '/wallet/0_A-b',
      body: { jsonrpc: '2.0', id: i + 1, method, params },
    });
  }
  assert.deepEqual(await rpc('getblockchaininfo'), { method: 'getblockchaininfo' });
  assert.equal(state.requests[3].path, '/');
  assert.equal(rpc.wallet, undefined);
});

test('node and wallet share a rotating cookie but keep independent IDs, routes and reply limits', async t => {
  const { state, rotateCookie, rpc, wallet } = await fixture(t);
  const envelope = JSON.stringify({ jsonrpc: '2.0', id: 1, result: '' });
  let payload = 'x'.repeat(walletLimit - Buffer.byteLength(envelope));
  state.respond = (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result: payload }));

  // Both accept exactly 2 MiB. Only the node may read one byte more.
  assert.equal((await rpc('getpeerinfo')).length, payload.length);
  assert.equal((await wallet('getwalletinfo')).length, payload.length);
  rotateCookie('\n');
  payload += 'x';
  await assert.rejects(wallet('getwalletinfo'), { message: 'Wallet RPC unavailable' });
  assert.equal((await rpc('getpeerinfo')).length, payload.length);
  assert.deepEqual(state.requests.map(({ path, body }) => [path, body.id]), [
    ['/', 1], ['/wallet/0_A-b', 1], ['/wallet/0_A-b', 2], ['/', 2],
  ]);
});

test('wallet reader accepts only fixed names and ordinary data options without getters', () => {
  const base = { datadir: '/private/data', port: 18443, name: 'bob' };
  let accesses = 0;
  const getter = { ...base, get name() { accesses++; return 'bob'; } };
  for (const name of [
    '', 1, null, {}, 'a'.repeat(49), 'date.txt', '../bob', 'bob?', 'a/b', 'a#', 'b%20', 'b\n', 'a ', 'b\\a', '\x00', 'é',
  ]) {
    assert.throws(() => createWalletReader({ ...base, name }), /validation/);
  }
  for (const bad of [
    null, {}, getter, new Proxy(base, {}), Object.create(base), { ...base, host: '127.0.0.1' },
    { ...base, [Symbol()]: true }, { ...base, datadir: '../lab' }, { ...base, port: '18443' }, { ...base, port: 65536 },
  ]) {
    assert.throws(() => createWalletReader(bad), /validation/);
  }
  assert.equal(accesses, 0);
  assert.doesNotThrow(() => createWalletReader({ ...base, name: 'a'.repeat(48) }));
});

test('wallet RPC rejects writes, aliases, alternate queries and cross-route access before dialing', async t => {
  const { wallet, rpc, state } = await fixture(t);
  for (const bad of [
    ['stop'], ['sendqbit'], ['walletpassphrase'], ['walletlock'], ['getnewqbitaddress'],
    ['getblockchaininfo'], ['getqbitbalance', null], ['getwalletinfo', {}], ['getwalletinfo '],
    [{ toJSON: () => 'getwalletinfo' }], ['listtransactions'], ['listtransactions', '*', 101, 0],
    ['listtransactions', 'bob', 101, 0, true], ['listtransactions', '*', 100, 0, true],
    ['listtransactions', '*', 101, 1, true], ['listtransactions', '*', 101, 0, 1],
    ['listtransactions', '*', 101, 0, false], [...history, null],
  ]) {
    await assert.rejects(wallet(...bad), /validation/);
  }
  for (const args of [['getwalletinfo'], ['getqbitbalance'], history]) {
    await assert.rejects(rpc(...args), /validation/);
  }
  assert.deepEqual(state.requests, []);
});

test('wallet reader refuses insecure cookie paths and contents without revealing the path', async t => {
  const lab = await fixture(t);
  await checkCookieRefusals(lab, () => assert.rejects(lab.wallet('getwalletinfo'), {
    message: 'Wallet RPC unavailable',
  }));
});

test('wallet reader bounds streams and rejects malformed responses, redirects and mixed RPC results', async t => {
  const { wallet, state } = await fixture(t);
  await checkInvalidReplies(state, () => wallet('getwalletinfo'), {
    label: 'Wallet RPC', limit: walletLimit, code: -18, redirect: '/wallet/other',
  });
});

test('wallet reads ignore process proxies and refuse network debugging before opening the cookie', async t => {
  const { options, state } = await fixture(t);
  const script = 'import { createWalletReader } from ' + JSON.stringify(moduleURL) + ';' +
    'await createWalletReader(' + JSON.stringify(options) + ').wallet("getwalletinfo")';
  const child = (code, extra) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, ...extra }, timeout: 10_000,
  });
  const proxy = 'http://127.0.0.1:1';
  await child(script, { NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '', HTTP_PROXY: proxy, http_proxy: proxy });
  const debug = 'import { createWalletReader } from ' + JSON.stringify(moduleURL) + ';' +
    'try { createWalletReader(' + JSON.stringify(options) + '); process.exitCode = 1; } catch {}';
  await child(debug, { NODE_DEBUG: 'http,net' });
  assert.equal(state.requests.length, 1);
});
