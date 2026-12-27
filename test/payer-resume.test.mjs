import assert from 'node:assert/strict';
import test from 'node:test';
import { recoveryFailure, resumePayer } from '../lab/payer-resume.mjs';

const txid = 'ab'.repeat(32);
const tip = 'cd'.repeat(32);
const utxoHash = 'ef'.repeat(32);
const phases = [
  'preflight', 'startup', 'connection', 'download', 'inclusion',
  'wallet-load', 'accounting', 'ledger', 'status',
];
const finalState = { height: 102, tip, pending: 0, connections: 1, networkactive: true };
const payment = { txid, txSentBytes: 0, txReceivedBytes: 0 };

function fixture(overrides = {}) {
  const calls = [];
  const handlers = {
    preflight: () => {},
    start: () => rpc,
    connected: () => ({ bytesrecv_per_msg: { block: 200, cmpctblock: 85 } }),
    getblockcount: () => 102,
    getmempoolinfo: () => ({ loaded: true }),
    listwallets: () => [],
    getrawmempool: () => [],
    getbestblockhash: () => tip,
    getblock: () => ({ tx: ['01'.repeat(32), txid] }),
    loadwallet: () => ({ name: 'payer' }),
    inspect: () => payment,
    verifychain: () => true,
    gettxoutsetinfo: () => ({ bestblock: tip, hash_serialized_3: utxoHash }),
    status: () => finalState,
    ...overrides,
  };
  async function rpc(method, ...args) {
    calls.push([method, ...args]);
    return handlers[method](...args);
  }
  const invoke = method => (...args) => rpc(method, ...args);
  const run = () => resumePayer({
    txid, preflight: invoke('preflight'), start: invoke('start'), connected: invoke('connected'),
    inspect: invoke('inspect'), status: invoke('status'),
  });
  return { calls, run };
}

test('recovery verifies the block before loading the wallet and audits the ledger before returning', async () => {
  const { calls, run } = fixture();
  const result = await run();
  assert.deepEqual(result, {
    ...finalState, ...payment, recovery: phases, blockBytes: 285, loadedAfterSync: true,
    verified: true, utxoHash,
  });
  assert.deepEqual(calls, [
    ['preflight'], ['start'], ['connected'], ['getblockcount'], ['getmempoolinfo'], ['connected'],
    ['listwallets'], ['getrawmempool'], ['getbestblockhash'], ['getblock', tip],
    ['loadwallet', 'payer'], ['inspect', true], ['verifychain', 4, 0],
    ['gettxoutsetinfo', 'hash_serialized_3'], ['status'],
  ]);
});

test('only the post-download peer observation can establish block traffic', async () => {
  for (const field of ['block', 'cmpctblock']) {
    let checks = 0;
    const { run } = fixture({
      connected: () => ({ bytesrecv_per_msg: ++checks === 1 ? {} : { [field]: 285 } }),
    });
    assert.equal((await run()).blockBytes, 285);
    assert.equal(checks, 2);
  }
});

// Exercise every phase without a daemon or real credentials. Unexpected
// messages, callback codes, nested causes and stack paths must stay private.
const marker = 'synthetic-sensitive-field-91';
function fail() {
  const error = new Error('RPC failed: ' + marker, { cause: new Error(marker) });
  error.code = marker;
  error.stack = 'Error: ' + marker + '\n    at local (/private/' + marker + '/p2p-node.mjs:48:5)';
  throw error;
}

for (const [phase, method, direct] of [
  ['preflight', 'preflight'], ['startup', 'start'], ['connection', 'connected'],
  ['download', 'getblockcount', true], ['inclusion', 'getblock', true],
  ['wallet-load', 'loadwallet', true], ['accounting', 'inspect'],
  ['ledger', 'gettxoutsetinfo', true], ['status', 'status'],
]) {
  test('a failure in ' + phase + ' stops recovery and exposes only a sanitized diagnostic', async () => {
    const { calls, run } = fixture({ [method]: fail });
    await assert.rejects(run(), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.diagnostic.phase, phase);
      assert.equal(typeof error.diagnostic.kind, 'string');
      assert.ok(error.diagnostic.kind.length > 0);
      if (direct) assert.equal(error.diagnostic.method, method);
      assert.equal(error.cause, undefined);
      for (const value of [error.message, error.stack, JSON.stringify(error), JSON.stringify(error.diagnostic)]) {
        assert.ok(!value.includes(marker));
      }
      return true;
    });
    assert.equal(calls.at(-1)[0], method);
    assert.equal(calls.filter(([name]) => name === method).length, 1);
  });
}

test('the guest can report a failure class without copying the rejected RPC data', async () => {
  for (const [message, code, kind] of [
    [marker, -28, 'rpc-rejected'],
    [marker, 'ECONNRESET', 'transport'],
    [marker, 'ERR_ASSERTION', 'assertion'],
    ['Timed out waiting for ' + marker, undefined, 'timeout'],
    ['Local RPC unavailable', undefined, 'rpc-unavailable'],
    ['Missing RPC result', undefined, 'rpc-reply'],
    ['Invalid RPC cookie', undefined, 'credential'],
    ['P2P daemon exited before readiness', undefined, 'daemon-exit'],
    [marker, marker, 'unknown'],
  ]) {
    const fault = Object.assign(new Error(message), { code, diagnostic: { method: marker } });
    assert.deepEqual(recoveryFailure(fault), { kind });
    const { run } = fixture({ getblock: () => { throw fault; } });
    await assert.rejects(run(), error => {
      assert.deepEqual(recoveryFailure(error), { kind, phase: 'inclusion', method: 'getblock' });
      return true;
    });
  }
});

test('missing block traffic or an inconsistent inclusion prevents wallet loading', async () => {
  for (const overrides of [
    { connected: () => ({ bytesrecv_per_msg: { tx: 285 } }) },
    { listwallets: () => ['payer'] },
    { getrawmempool: () => [txid] },
    { getblock: () => ({ tx: ['reward', tip] }) },
    { getblock: () => ({ tx: ['reward', txid, txid] }) },
  ]) {
    const { calls, run } = fixture(overrides);
    await assert.rejects(run());
    assert.ok(!calls.some(([method]) => method === 'loadwallet'));
  }
});

test('a different wallet, repeated payment traffic or conflicting ledger cannot produce a result', async () => {
  for (const [phase, overrides] of [
    ['wallet-load', { loadwallet: () => ({ name: 'other' }) }],
    ['accounting', { inspect: () => ({ ...payment, txSentBytes: 1 }) }],
    ['ledger', { verifychain: () => false }],
    ['ledger', { gettxoutsetinfo: () => ({ bestblock: txid, hash_serialized_3: utxoHash }) }],
    ['ledger', { gettxoutsetinfo: () => ({ bestblock: tip, hash_serialized_3: marker }) }],
    ['status', { status: () => ({ ...finalState, tip: txid }) }],
    ['status', { status: () => ({ ...finalState, pending: 1 }) }],
    ['status', { status: () => ({ ...finalState, connections: 0 }) }],
  ]) {
    await assert.rejects(fixture(overrides).run(), error => error.diagnostic.phase === phase);
  }
});
