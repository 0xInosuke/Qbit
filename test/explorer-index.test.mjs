import assert from 'node:assert/strict';
import test from 'node:test';
import { Chain, GENESIS, UNIT, blockBytes, formatAmount, signingBytes, txid } from '../chain.mjs';
import { createWallet, signBytes } from '../wallet.mjs';
import { ExplorerIndex } from '../explorer/index.mjs';
import example from '../example.json' with { type: 'json' };

const alice = createWallet();
const bob = createWallet();
const carol = createWallet();

test('explorer resolves the example by height, full hash, transaction ID and address', () => {
  const chain = Chain.fromSnapshot(example);
  const index = new ExplorerIndex(chain);
  const [genesis, first, last] = example;
  const [tx] = last.transactions;
  const id = txid(tx);
  const block = index.lookup(' #2 ');
  assert.equal(block.type, 'block');
  assert.deepEqual(index.lookup(last.hash.toUpperCase()), block);
  assert.deepEqual(index.lookup('2'), block);
  assert.equal(index.lookup('0').item.hash, genesis.hash);
  assert.equal(index.lookup('#0').item.bits, 0);
  assert.equal(index.lookup(1).item.bits, 12);
  assert.equal(block.item.timestamp, null);
  assert.equal(block.item.bytes, blockBytes(last));
  assert.deepEqual(block.item.txids, [id]);
  assert.equal(block.item.txCount, 1);
  assert.equal(index.txCount, 1);
  const hit = index.lookup(id.toUpperCase());
  assert.equal(hit.type, 'transaction');
  assert.deepEqual(hit.item, {
    id, height: 2, blockHash: last.hash, timestamp: null, from: first.miner,
    inputs: tx.inputs, outputs: tx.outputs.map(o => ({ address: o.address, value: formatAmount(o.value) })),
    amount: '10', bytes: Buffer.byteLength(JSON.stringify(tx)),
  });
  const payer = index.lookup(first.miner);
  assert.equal(payer.type, 'address');
  assert.deepEqual(payer.item, {
    address: first.miner, balance: '40', received: '0', sent: '10', mined: '50',
    txCount: 1, transactions: [hit.item], rewardCount: 1, rewards: [index.lookup('1').item],
  });
  for (const address of [first.miner, tx.outputs[0].address, last.miner]) {
    assert.equal(index.lookup(address).item.balance, formatAmount(chain.balance(address)));
  }
});

test('explorer treats an unused address as empty and rejects invalid or ambiguous lookups', () => {
  const index = new ExplorerIndex(new Chain());
  const { address } = alice;
  const badChecksum = address.slice(0, -1) + (address.endsWith('0') ? '1' : '0');
  assert.deepEqual(index.lookup(address).item, {
    address, balance: '0', mined: '0', received: '0', sent: '0',
    txCount: 0, transactions: [], rewardCount: 0, rewards: [],
  });
  for (const q of [null, undefined, {}, ['0'], -1, 1.2, '', '#', '#-1', '0e0', '0x0', '0.0',
    '#1', '0'.repeat(64), GENESIS.hash.slice(0, -1), address.toUpperCase(), badChecksum,
    'a'.repeat(129), '__proto__']) {
    assert.equal(index.lookup(q), null);
  }
  assert.throws(() => index.refresh(example), /chain/);
  assert.equal(index.lookup('#0').item.hash, GENESIS.hash);
});

test('explorer counts repeated recipients once, omits change and preserves eight decimal places', () => {
  const chain = new Chain();
  chain.mine(alice.address);
  const tx = chain.payment(alice, bob.address, UNIT);
  tx.outputs = [
    { address: bob.address, value: UNIT },
    { address: carol.address, value: 2 * UNIT },
    { address: bob.address, value: 1 },
    { address: alice.address, value: 47 * UNIT - 1 },
  ];
  tx.signature = signBytes(alice.privateKey, signingBytes(tx));
  chain.mine(carol.address, [tx]);
  const self = chain.payment(alice, alice.address, 1);
  chain.mine(bob.address, [self]);
  const index = new ExplorerIndex(chain);
  const [a, b, c] = [alice, bob, carol].map(w => index.lookup(w.address).item);
  assert.deepEqual([a.balance, b.balance, c.balance], ['46.99999999', '51.00000001', '52']);
  assert.deepEqual([a.sent, a.received, b.received, c.received], ['3.00000001', '0', '1.00000001', '2']);
  assert.deepEqual([a.txCount, b.txCount, c.txCount], [2, 1, 1]);
  assert.deepEqual(a.transactions.map(t => t.amount), ['0', '3.00000001']);
  assert.deepEqual(index.transactions(1, 1).map(t => t.id), [txid(tx)]);
});

test('explorer indexes only new blocks and bounds recent histories without truncating totals', () => {
  const chain = new Chain();
  const snapshot = chain.snapshot.bind(chain);
  const starts = [];
  chain.snapshot = start => { starts.push(start); return snapshot(start); };
  const index = new ExplorerIndex(chain);
  index.refresh(chain);
  chain.mine(alice.address);
  index.refresh(chain);
  const base = Math.floor(Date.now() / 1000) - 300;
  for (let i = 1; i <= 26; i++) {
    chain.mine(alice.address, [chain.payment(alice, bob.address, 1)], base + i * 10);
  }
  index.refresh(chain);
  index.refresh(chain);
  assert.deepEqual(starts, [0, 1, 2]);
  assert.equal(index.txCount, 26);
  const account = index.lookup(alice.address).item;
  assert.equal(account.txCount, 26);
  assert.equal(account.rewardCount, 27);
  assert.equal(account.transactions.length, 25);
  assert.equal(account.rewards.length, 25);
  assert.equal(account.balance, formatAmount(chain.balance(alice.address)));
  assert.equal(index.lookup(bob.address).item.received, '0.00000026');
  assert.equal(account.transactions[0].timestamp, base + 260);
  assert.equal(account.rewards[0].hash, chain.tip);
  assert.deepEqual(index.blocks(1, 2).map(b => b.height), [26, 25]);
  assert.deepEqual(index.transactions(24).map(t => t.height), [3, 2]);
  assert.equal(index.blocks().length, 10);
  for (const args of [[-1], [0, 0], [0, 1.1], [500], [NaN]]) {
    assert.deepEqual(index.blocks(...args), []);
    assert.deepEqual(index.transactions(...args), []);
  }
});

test('explorer discards orphaned hashes, payments, balances and rewards on reorg or truncation', () => {
  const chain = Chain.fromSnapshot(example);
  const index = new ExplorerIndex(chain);
  const old = chain.tip;
  const id = index.transactions()[0].id;
  const other = new Chain();
  for (let i = 0; i < 3; i++) other.mine(alice.address);
  chain.sync(other.snapshot());
  index.refresh(chain);
  assert.equal(index.lookup(old), null);
  assert.equal(index.lookup(id), null);
  assert.equal(index.lookup(example[1].miner).item.balance, '0');
  assert.equal(index.txCount, 0);
  assert.equal(index.lookup(alice.address).item.mined, '150');
  index.refresh(new Chain());
  assert.equal(index.lookup(other.tip), null);
  assert.equal(index.lookup(alice.address).item.rewardCount, 0);
  assert.deepEqual(index.blocks().map(b => b.height), [0]);
});

test('explorer never exports signing material or mutable references to cached data', () => {
  const index = new ExplorerIndex(Chain.fromSnapshot(example));
  const [tx] = index.transactions();
  const [block] = index.blocks();
  const account = index.lookup(tx.from).item;
  const report = JSON.stringify([tx, block, account]);
  assert.doesNotMatch(report, /privateKey|publicKey|signature/);
  assert.equal(report.includes(example[2].transactions[0].publicKey), false);
  assert.throws(() => { tx.outputs[0].value = '0'; }, TypeError);
  assert.throws(() => tx.inputs.pop(), TypeError);
  assert.throws(() => block.txids.pop(), TypeError);
  assert.throws(() => { account.rewards[0].hash = ''; }, TypeError);
  account.transactions.length = 0;
  account.balance = '900';
  assert.equal(index.lookup(tx.from).item.transactions.length, 1);
  assert.equal(index.lookup(tx.from).item.balance, '40');
});
