// Drive the real explorer and its in-memory index from a synthetic regtest ledger.
import assert from 'node:assert/strict';
import { get } from 'node:http';
import test from 'node:test';
import { startExplorer } from '../native/server.mjs';

const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hex = n => n.toString(16).padStart(64, '0');
const txid = 'ab'.repeat(32);
const address = 'qbcrt1z' + 'a'.repeat(58);
const miner = 'qbcrt1z' + 'c'.repeat(58);
const output = (n, value, address) => ({ n, value, scriptPubKey: { address } });
const payment = {
  txid, vin: [{ txid: hex(1), vout: 0 }],
  vout: [output(0, 7, address), output(1, 0.00000001, address), output(2, 0), output(3, 42.99997089, miner)],
};

async function fixture(t) {
  const chain = [];
  const state = { pool: [payment], calls: 0, offline: false };
  let serial = 0;
  function mine(...payments) {
    const height = chain.length;
    const reward = { txid: hex(serial), vin: [{ coinbase: '00' }], vout: [output(0, 50, miner)] };
    const hash = height ? hex(10_000 + serial) : genesis;
    chain.push({
      hash, height, previousblockhash: chain.at(-1)?.hash, time: 1231006505 + height * 600,
      size: 250, weight: 1000, nTx: payments.length + 1, tx: [reward, ...payments],
    });
    serial++;
    return hash;
  }
  while (chain.length <= 100) mine();

  async function rpc(method, arg) {
    state.calls++;
    if (state.offline) throw new Error('Fixture offline');
    switch (method) {
      case 'getblockchaininfo':
        return { chain: 'regtest', pruned: false, blocks: chain.length - 1, bestblockhash: chain.at(-1).hash };
      case 'getnetworkinfo': return { version: 320100, connections: 0 };
      case 'getpeerinfo': return [];
      case 'help': return 'getnewqbitaddress "label"';
      case 'getmempoolinfo': return { loaded: true };
      case 'getrawmempool': return { txids: state.pool.map(tx => tx.txid), mempool_sequence: serial };
      case 'getrawtransaction': return state.pool.find(tx => tx.txid === arg);
      case 'getblockhash': return chain[arg].hash;
      case 'getblock': {
        const block = chain.find(row => row.hash === arg);
        return { ...block, confirmations: chain.length - block.height };
      }
      default: assert.fail('Unexpected explorer RPC');
    }
  }

  const app = await startExplorer({ rpc, port: 0 });
  t.after(() => app.close());
  async function query(params, status = 200) {
    const response = await new Promise((resolve, reject) => {
      get(app.url + '/api?' + params, { agent: false, signal: AbortSignal.timeout(5000) }, resolve)
        .on('error', reject);
    });
    assert.equal(response.statusCode, status, params);
    let body = '';
    for await (const chunk of response) body += chunk;
    return JSON.parse(body);
  }
  const receipt = vout => query('q=' + txid + '&vout=' + vout);
  return { state, chain, mine, query, receipt };
}

test('a receipt isolates one output even when two credits share an address', async t => {
  const { query, receipt } = await fixture(t);
  const first = await receipt(0);
  const second = await query('vout=1&q=' + txid.toUpperCase());
  assert.equal(first.type, 'receipt');
  assert.equal(first.info.stale, false);
  assert.deepEqual(first.item, {
    txid, vout: 0, address, sats: 700_000_000, blockHash: null, height: null, confirmations: 0,
  });
  assert.deepEqual(second.item, { ...first.item, vout: 1, sats: 1 });
  assert.deepEqual(first.account, {
    address, balanceSats: 0, spendableSats: 0, immatureSats: 0, pendingSats: 700_000_001,
    receivedSats: 0, sentSats: 0, txCount: 1,
  });
  assert.deepEqual(second.account, first.account);
  assert.equal((await query('q=' + txid)).type, 'transaction');
});

test('the same output follows a replacement branch without counting its credit twice', async t => {
  const { chain, state, mine, receipt } = await fixture(t);
  state.pool = [];
  const orphan = mine(payment);
  const first = await receipt(1);
  assert.equal(first.item.blockHash, orphan);
  assert.equal(first.account.receivedSats, 700_000_001);
  chain.pop();
  const replacement = mine();
  state.pool = [payment];
  const pending = await receipt(1);
  assert.equal(pending.info.tip, replacement);
  assert.deepEqual(pending.item, { ...first.item, height: null, blockHash: null, confirmations: 0 });
  assert.equal(pending.account.receivedSats, 0);
  assert.equal(pending.account.pendingSats, 700_000_001);

  state.pool = [];
  const active = mine(payment);
  mine();
  const settled = await receipt(1);
  assert.deepEqual(settled.item, { txid, vout: 1, address, sats: 1, height: 102, blockHash: active, confirmations: 2 });
  assert.deepEqual(settled.account, {
    address, balanceSats: 700_000_001, spendableSats: 700_000_001, immatureSats: 0, pendingSats: 0,
    receivedSats: 700_000_001, sentSats: 0, txCount: 1,
  });
  assert.deepEqual((await receipt(1)).account, settled.account);
});

test('a read outage preserves the complete pending receipt until a fresh confirmation arrives', async t => {
  const { state, mine, receipt } = await fixture(t);
  const before = await receipt(0);
  state.offline = true;
  state.pool = [];
  const blockHash = mine(payment);
  assert.deepEqual(await receipt(0), { ...before, info: { ...before.info, stale: true } });
  state.offline = false;
  const after = await receipt(0);
  assert.equal(after.info.stale, false);
  assert.equal(after.info.tip, blockHash);
  assert.deepEqual(after.item, { ...before.item, blockHash, height: 101, confirmations: 1 });
  assert.equal(after.account.pendingSats, 0);
  assert.equal(after.account.spendableSats, 700_000_001);
});

test('spending a received output changes the address balance but preserves the original receipt', async t => {
  const { state, mine, receipt } = await fixture(t);
  const spend = { txid: hex(8000), vin: [{ txid, vout: 0 }], vout: [output(0, 6.9999709, miner)] };
  mine(payment);
  state.pool = [spend];
  const pendingSpend = await receipt(0);
  assert.equal(pendingSpend.item.sats, 700_000_000);
  assert.equal(pendingSpend.account.pendingSats, -700_000_000);
  assert.equal(pendingSpend.account.spendableSats, 1);
  state.pool = [];
  mine(spend);
  const confirmedSpend = await receipt(0);
  assert.deepEqual(confirmedSpend.item, { ...pendingSpend.item, confirmations: 2 });
  assert.deepEqual(confirmedSpend.account, {
    address, balanceSats: 1, spendableSats: 1, immatureSats: 0, pendingSats: 0,
    receivedSats: 700_000_001, sentSats: 700_000_000, txCount: 2,
  });
});

test('unknown, coinbase, unaddressed and absent outputs have no receipt', async t => {
  const { query } = await fixture(t);
  for (const [id, vout] of [[hex(9000), 0], [hex(1), 0], [genesis, 0], [txid, 2], [txid, 4], [txid, 4294967295]]) {
    const result = await query('q=' + id + '&vout=' + vout);
    assert.equal(result.info.stale, false);
    assert.deepEqual(result, { info: result.info, type: 'missing' });
  }
});

test('malformed and ambiguous receipt requests are rejected before any RPC read', async t => {
  const { query, state } = await fixture(t);
  const valid = 'q=' + txid + '&vout=0';
  const invalid = ['', '00', '01', '-1', '-0', '%2B1', '1.0', '1e0', '0x1', '%201', '1%20', '4294967296'];
  for (const params of [
    ...invalid.map(index => 'q=' + txid + '&vout=' + index),
    'vout=0', 'q=1&vout=0', 'q=' + address + '&vout=0', 'q=' + txid.slice(1) + '&vout=0',
    'q=' + 'g'.repeat(64) + '&vout=0', 'q=' + txid + '0&vout=0',
    valid + '&page=1', valid + '&list=blocks', valid + '&q=' + txid,
    valid + '&vout=1', valid + '&%76out=0', valid + '&other=1',
  ]) {
    assert.deepEqual(await query(params, 400), { error: 'Invalid explorer query' });
  }
  assert.equal(state.calls, 0);
});
