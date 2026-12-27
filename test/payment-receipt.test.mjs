import assert from 'node:assert/strict';
import test from 'node:test';
import { change, funded, genesis, name, tip } from '../test-support/payment-scenario.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';

const refused = error => error.message === 'Cannot verify the payment. Do not repeat it based on this check.' &&
  !error.cause;
const id = n => n.toString(16).padStart(64, '0');

// The wallet fixture knows one funding output at height 2. Give the explorer
// a distinct public RPC view including an unrelated credit to the same address.
function fixture(confirmed = false) {
  const lab = funded();
  const { row, active, handlers, pool, parent, coin, point, call } = lab;
  const { txid } = row;
  const receipt = { vout: 0, address: lab.send.address, sats: 250_000_000 };
  const tx = structuredClone(row.decoded);
  const blockHash = h => [genesis, id(1), parent.blockhash][h] ?? (h === 102 ? tip : id(h));
  const output = (n, value = 0, address) => ({ n, value, scriptPubKey: { address } });
  const blocks = new Map();
  for (let h = 0; h <= 102; h++) {
    const reward = { txid: id(200 + h), vin: [{ coinbase: '01' }], vout: [output(0)] };
    if (h === 1) reward.vout = [output(0, 1, receipt.address)];
    if (h === 2) Object.assign(reward, { txid: parent.txid, vout: [output(0), output(1), coin] });
    const transactions = confirmed && h === 102 ? [reward, tx] : [reward];
    blocks.set(blockHash(h), {
      hash: blockHash(h), height: h, confirmations: 103 - h, previousblockhash: h ? blockHash(h - 1) : null,
      time: h, size: 500, weight: 2000, tx: transactions, nTx: transactions.length,
    });
  }
  if (confirmed) {
    pool.txids = [];
    Object.assign(row, { confirmations: 1, blockheight: 102, blockhash: tip });
    Object.assign(active, { confirmations: 1, blockhash: tip, in_active_chain: true });
    handlers.gettxout = () => null;
    handlers.gettxspendingprevout = () => [point];
  }
  const reads = [];
  const explorer = {
    getnetworkinfo: handlers.getnetworkinfo, getpeerinfo: handlers.getpeerinfo,
    getblockchaininfo: handlers.getblockchaininfo, getmempoolinfo: handlers.getmempoolinfo,
    getrawmempool: handlers.getrawmempool, help: handlers.help,
    getblockhash: blockHash, getblock: hash => blocks.get(hash), getrawtransaction: () => tx,
  };
  async function reader(method, ...args) {
    reads.push(method);
    return structuredClone(explorer[method](...args));
  }
  const options = { name, txid, receipt };
  const read = overrides => readPaymentStatus(call, call, { ...options, ...overrides }, reader);
  return { ...lab, options, receipt, read, tx, explorer, reads, blocks };
}

test('a matching receipt uses one output, independent of other credits to that address', async () => {
  for (const confirmed of [false, true]) {
    const { read, reads, receipt, row } = fixture(confirmed);
    const result = await read();
    assert.deepEqual(result.receipt, { ...receipt, fragment: '#q=' + row.txid + '&vout=0' });
    assert.equal(result.status, confirmed ? 'confirmed' : 'pending');
    assert.equal(result.blockHash, confirmed ? tip : null);
    assert.equal(result.confirmations, Number(confirmed));
    assert.equal(result.reconciliation[confirmed ? 'confirmedDebitSats' : 'pendingDebitSats'], 250_002_910);
    assert.equal(result.retry, false);
    assert.equal(result.walletLocked, true);
    assert.ok(reads.includes('getblock'));
    assert.ok(reads.every(method => !/wallet|balance|address|^gettransaction$/.test(method)));
    assert.doesNotMatch(JSON.stringify(result), /txinwitness|scriptPubKey|cookie|walletname|#session|account/i);
  }
});

test('invalid requests and wallet mismatches cannot trigger an index scan', async () => {
  const { read, receipt, reads, options, call } = fixture();
  for (const overrides of [
    { reconcile: false }, { change: true }, { compare: id(43) }, { spentBy: id(44) }, { receipt: null },
    ...[{ vout: 1 }, { vout: -0 }, { address: change }, { sats: receipt.sats + 1 }, { sats: '250000000' }]
      .map(fields => ({ receipt: { ...receipt, ...fields } })),
  ]) await assert.rejects(read(overrides), refused);
  await assert.rejects(readPaymentStatus(call, call, options), refused);
  assert.deepEqual(reads, []);
});

test('a receipt requires a pending or confirmed debit in the locked payer wallet', async () => {
  const lab = fixture();
  lab.pool.txids = [];
  lab.handlers.gettxout = () => lab.unspent;
  lab.handlers.gettxspendingprevout = () => [lab.point];
  await assert.rejects(lab.read(), refused);
  lab.handlers.gettransaction = () => { throw Object.assign(new Error('private'), { code: -5 }); };
  await assert.rejects(lab.read(), refused);
  assert.deepEqual(lab.reads, []);
});

test('a detached prior block can be checked without treating it as a current confirmation', async () => {
  const { read, row, handlers } = fixture();
  const hash = id(700);
  const original = handlers.getrawtransaction;
  handlers.getblock = () => ({
    hash, height: 102, confirmations: -1, nTx: 2, tx: [id(701), row.txid],
  });
  handlers.getrawtransaction = (txid, verbose, block) => block === hash
    ? { txid, hash: row.wtxid, hex: row.hex, blockhash: hash, in_active_chain: false, confirmations: 0 }
    : original(txid, verbose, block);
  const status = await read({ previousBlock: hash });
  assert.deepEqual(status.previousBlock, { hash, height: 102, active: false, outcome: 'disconnected' });
  assert.equal(status.blockHash, null);
  assert.equal(status.status, 'pending');
  assert.equal(status.receipt.fragment, '#q=' + row.txid + '&vout=0');
});

test('a different tip, pool sequence, pool membership or network state invalidates the index', async () => {
  for (const fields of [
    { getblockchaininfo: { bestblockhash: id(88) } }, { getblockchaininfo: { initialblockdownload: true } },
    { getnetworkinfo: { networkactive: true } }, { getrawmempool: { mempool_sequence: 8 } },
    { getrawmempool: { txids: [id(89)] } },
  ]) {
    const { read, explorer } = fixture();
    const [[method, delta]] = Object.entries(fields);
    const before = explorer[method]();
    explorer[method] = () => ({ ...before, ...delta });
    await assert.rejects(read(), refused);
  }
});

test('a confirmed wallet entry cannot validate a missing, moved or different public output', async () => {
  for (const mutate of [
    ({ tx }) => tx.txid = id(999),
    ({ tx }) => tx.vout[0].value = 2.49,
    ({ tx }) => tx.vout[0].scriptPubKey.address = change,
    ({ blocks }) => {
      const last = blocks.get(tip), prior = blocks.get(id(101));
      prior.tx.push(last.tx.pop());
      last.nTx--;
      prior.nTx++;
    },
  ]) {
    const lab = fixture(true);
    mutate(lab);
    await assert.rejects(lab.read(), refused);
  }
});

test('wallet state and transaction history are read again after building the public index', async () => {
  for (const mutate of [
    lab => lab.info.unlocked_until++,
    lab => lab.pool.mempool_sequence++,
    lab => lab.row.confirmations++,
  ]) {
    const lab = fixture();
    const getBlock = lab.explorer.getblock;
    lab.explorer.getblock = hash => {
      if (hash === tip) mutate(lab);
      return getBlock(hash);
    };
    await assert.rejects(lab.read(), refused);
    assert.ok(lab.reads.includes('getblock'));
  }
});
