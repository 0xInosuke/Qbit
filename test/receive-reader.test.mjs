import assert from 'node:assert/strict';
import test from 'node:test';
import { rpcFixture } from '../test-support/rpc-fixture.mjs';
import { createComparisonReader, createReceiveReader, createWalletReader } from '../wallet/rpc.mjs';

const address = 'qbcrt1z' + 'q'.repeat(58);
const other = 'qbcrt1z' + 'p'.repeat(58);
const first = 'ab'.repeat(32);
const second = 'cd'.repeat(32);
const history = ['listreceivedbyaddress', 0, true, true, address];
const lookup = id => ['gettransaction', id, true, true];
const info = ['getaddressinfo', address];
const listed = (...txids) => [{ address, txids }];

async function fixture(t) {
  const { state, datadir, port } = await rpcFixture(t);
  state.ids = [first];
  state.calls = [];
  state.respond = (res, id, { method, params }) => {
    state.calls.push([method, ...params]);
    const send = result => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    const next = state.next;
    state.next = null;
    if (next) return next(send, () => res.writeHead(401).end(state.cookie));
    if (method === 'getaddressinfo') return send({ address });
    if (method === 'listreceivedbyaddress') return send(listed(...state.ids));
    if (method === 'gettransaction') return send({ txid: params[0] });
    send({ method });
  };
  t.after(() => {
    for (const { method, path } of state.requests) {
      assert.equal(method, 'POST');
      assert.equal(path, '/wallet/lab');
    }
  });

  const base = { datadir, port, name: 'lab' };
  const options = { ...base, address };
  const { rpc, wallet } = createReceiveReader(options);
  options.address = other;
  return { rpc, wallet, base, state };
}

test('receive reader requires one immutable address without widening the ordinary wallet interface', async t => {
  const { rpc, wallet, state, base } = await fixture(t);
  const old = createWalletReader(base);
  assert.throws(() => createWalletReader({ ...base, address }), /validation/);
  for (const bad of [
    undefined, null, address.slice(1), address + '0', address.toUpperCase(),
    address.slice(0, -1) + 'i', [address], { toString: () => address },
  ]) {
    assert.throws(() => createReceiveReader({ ...base, address: bad }), /validation/);
  }
  let touched = false;
  const getter = { ...base, get address() { touched = true; return address; } };
  assert.throws(() => createReceiveReader(getter), /validation/);
  assert.equal(touched, false);
  for (const args of [info, history, lookup(first)]) {
    await assert.rejects(old.wallet(...args), /validation/);
    await assert.rejects(rpc(...args), /validation/);
  }
  assert.deepEqual(state.calls, []);
  for (const args of [['getwalletinfo'], ['getqbitbalance'], ['listtransactions', '*', 101, 0, true]]) {
    assert.deepEqual(await wallet(...args), { method: args[0] });
  }
  assert.deepEqual(await wallet(...info), { address });
});

test('receive reader binds lookup rights to its last successful list and ignores mutable caller copies', async t => {
  const { wallet, state, base } = await fixture(t);
  await assert.rejects(wallet(...lookup(first)), /validation/);
  const rows = await wallet(...history);
  rows[0].txids.push(second);
  await assert.rejects(wallet(...lookup(second)), /validation/);
  const independent = createReceiveReader({ ...base, address });
  await assert.rejects(independent.wallet(...lookup(first)), /validation/);
  assert.deepEqual(await wallet(...lookup(first)), { txid: first });
  state.ids = [second, second];
  await wallet(...history);
  await assert.rejects(wallet(...lookup(first)), /validation/);
  assert.deepEqual(await wallet(...lookup(second)), { txid: second });
  state.ids = [];
  await wallet(...history);
  await assert.rejects(wallet(...lookup(second)), /validation/);
  assert.deepEqual(state.calls, [history, lookup(first), history, lookup(second), history]);
});

test('receive reader refuses alternate flags, paths, unknown hashes and writes before dialing', async t => {
  const { wallet, state } = await fixture(t);
  await wallet(...history);
  for (const args of [
    ['gettransaction', first, true], ['gettransaction', first, true, false],
    lookup(first.toUpperCase()), lookup([first]), [...lookup(first), null], ['getaddressinfo', other],
    [...info, 0], ['getnewqbitaddress'], ['sendqbit'], ['walletpassphrase'], ['listreceivedbyaddress'],
    ['listreceivedbyaddress', 1, true, true, address], ['listreceivedbyaddress', 0, false, true, address],
    ['listreceivedbyaddress', 0, true, false, address], ['listreceivedbyaddress', 0, true, true, other],
    [...history, true],
  ]) {
    await assert.rejects(wallet(...args), /validation/);
  }
  assert.deepEqual(state.calls, [history]);
});

test('receive reader rejects wrong or oversized lists and revokes previous lookups on failure', async t => {
  const { wallet, state } = await fixture(t);
  for (const bad of [
    null, [], [null], listed(first).concat(listed(second)), [{ address: other, txids: [first] }],
    [{ address }], listed(first, null), listed(first.toUpperCase()), listed('1'), listed(...Array(33).fill(first)),
  ]) {
    await wallet(...history);
    state.next = send => send(bad);
    await assert.rejects(wallet(...history), /validation/);
    await assert.rejects(wallet(...lookup(first)), /validation/);
  }
  state.ids = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(64, '0'));
  await wallet(...history);
  assert.deepEqual(await wallet(...lookup(state.ids[31])), { txid: state.ids[31] });
});

test('receive reader discards the full ID set on failed RPC or mismatched response', async t => {
  const { wallet, state } = await fixture(t);
  state.ids = [first, second];
  for (const args of [info, history, lookup(first)]) {
    await wallet(...history);
    state.next = (_send, refuse) => refuse();
    await assert.rejects(wallet(...args), { message: 'Wallet RPC unavailable' });
    await assert.rejects(wallet(...lookup(second)), /validation/);
    await wallet(...history);
    state.next = send => send({ txid: second, address: other });
    await assert.rejects(wallet(...args), /validation/);
    await assert.rejects(wallet(...lookup(second)), /validation/);
  }
});

test('late list and transaction responses cannot revive an earlier authorization or revoke the newer one',
  { timeout: 10_000 }, async t => {
    const { wallet, state } = await fixture(t);
    for (const args of [history, lookup(first)]) {
      state.ids = [first];
      await wallet(...history);
      const held = Promise.withResolvers();
      state.next = send => held.resolve(send);
      const delayed = assert.rejects(wallet(...args), /validation/);
      const release = await held.promise;
      if (args === history) await assert.rejects(wallet(...lookup(first)), /validation/);
      state.ids = [second];
      await wallet(...history);
      release(args === history ? listed(first) : { txid: first });
      await delayed;
      await assert.rejects(wallet(...lookup(first)), /validation/);
      assert.deepEqual(await wallet(...lookup(second)), { txid: second });
    }
  });

test('Only explicit terminal comparison can request the public descriptor inventory', async t => {
  const { base, state, wallet } = await fixture(t);
  const browser = createWalletReader(base);
  const targets = [address];
  const comparison = createComparisonReader(base, targets);
  targets[0] = other;
  for (const read of [wallet, browser.wallet]) {
    await assert.rejects(read('listdescriptors', false));
    await assert.rejects(read('listdescriptors', true));
  }
  const allowed = [
    ['getwalletinfo'], ['getqbitbalance'], ['listdescriptors', false],
    ['listreceivedbyaddress', 0, true, true], info,
  ];
  for (const call of allowed) await comparison.wallet(...call);
  assert.deepEqual(state.calls, allowed);
  for (const call of [
    ['listdescriptors'], ['listdescriptors', true], ['listdescriptors', 0],
    ['listdescriptors', false, false], ['getqbitbalance', 1], ['getwalletinfo', true],
    ['listreceivedbyaddress', 1, true, true], history, ['getaddressinfo', other], lookup(first),
    ['getnewqbitaddress'], ['backupwallet', 'file'], ['walletpassphrase'], ['sendqbit'],
  ]) {
    await assert.rejects(comparison.wallet(...call));
  }
  assert.deepEqual(state.calls, allowed);
});

test('Comparison addresses are bounded and transport errors do not expose credentials', async t => {
  const { base, state } = await fixture(t);
  for (const targets of [[], null, address, [other + '/more'], [123], Array(4097).fill(address)]) {
    assert.throws(() => createComparisonReader(base, targets));
  }
  const { wallet } = createComparisonReader(base, [address]);
  state.next = (_send, unauthorized) => unauthorized();
  await assert.rejects(wallet('listdescriptors', false), { message: 'Wallet RPC unavailable' });
  assert.deepEqual(state.calls, [['listdescriptors', false]]);
});
