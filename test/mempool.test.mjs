import assert from 'node:assert/strict';
import test from 'node:test';
import { Chain, UNIT, blockBytes, signingBytes, txid } from '../chain.mjs';
import { Mempool } from '../mempool.mjs';
import { createWallet, signBytes } from '../wallet.mjs';

const alice = createWallet();
const bob = createWallet();
const carol = createWallet();
const initial = new Chain();
initial.mine(alice.address);
initial.mine(bob.address);

function fixture() {
  const chain = Chain.fromSnapshot(initial.snapshot());
  const a = chain.payment(alice, carol.address, UNIT);
  const b = chain.payment(bob, carol.address, UNIT);
  return { chain, a, b, pool: new Mempool() };
}

const bytes = value => Buffer.byteLength(JSON.stringify(value));

test('pool rejects duplicate and competing spends without mutating the chain or stored copies', () => {
  const { chain, a, pool } = fixture();
  const original = structuredClone(a);
  assert.equal(pool.add(chain, a), txid(a));
  assert.throws(() => pool.add(chain, a), /already in/);
  assert.throws(() => pool.add(chain, chain.payment(alice, bob.address, UNIT)), /conflicts/);
  a.inputs.length = 0;
  pool.snapshot()[0].outputs[0].value = 1;
  pool.select(chain)[0].signature = '';
  assert.deepEqual(pool.select(chain), [original]);
  assert.deepEqual(chain.snapshot(), initial.snapshot());
  assert.equal(pool.size, 1);
  assert.equal(pool.bytes, bytes(original));
});

test('malformed, oversized and incorrectly signed payments reserve no inputs', () => {
  const { chain, a, pool } = fixture();
  for (const bad of [null, 1, [], new Uint8Array(4), JSON.stringify(a),
    { ...a, inputs: [1] }, { ...a, signature: true }, { ...a, outputs: [] },
    { ...a, outputs: [{ ...a.outputs[0], address: bob.address }, a.outputs[1]] },
  ]) assert.throws(() => pool.add(chain, bad));
  assert.throws(() => pool.add(chain, { ...a, signature: 'a'.repeat(1_000_000) }), /Transaction too large/);
  assert.equal(pool.size, 0);
  assert.equal(pool.bytes, 0);
  assert.equal(pool.add(chain, a), txid(a));
});

test('capacity is checked by count and exact encoded byte size', () => {
  const { chain, a, b } = fixture();
  for (const options of [{ maxBytes: -1 }, { maxBytes: 0.5 }, { maxCount: NaN }, { maxCount: 0 }]) {
    assert.throws(() => new Mempool(options));
  }
  for (const options of [{ maxCount: 1 }, { maxBytes: bytes(a) + bytes(b) - 1 }]) {
    const pool = new Mempool(options);
    pool.add(chain, a);
    assert.throws(() => pool.add(chain, b), /full/);
    assert.deepEqual(pool.snapshot(), [a]);
    assert.equal(pool.bytes, bytes(a));
  }
  const full = new Mempool({ maxBytes: bytes(a) + bytes(b) });
  full.add(chain, a);
  full.add(chain, b);
  assert.equal(full.bytes, bytes(a) + bytes(b));
});

test('a confirmed payment and an input spent differently are both removed', () => {
  const { chain, a, b, pool } = fixture();
  pool.add(chain, a);
  pool.add(chain, b);
  chain.mine(carol.address, [a]);
  pool.reconcile(chain);
  assert.deepEqual(pool.snapshot(), [b]);
  assert.equal(pool.bytes, bytes(b));
  assert.throws(() => pool.add(chain, a));
  const alternative = chain.payment(bob, alice.address, 2 * UNIT);
  chain.mine(carol.address, [alternative]);
  assert.deepEqual(pool.select(chain), []);
  assert.equal(pool.bytes, 0);
  assert.equal(pool.size, 0);
});

test('switching forks removes stale rewards while preserving a spend from the common ancestor', () => {
  const { chain, a, b, pool } = fixture();
  pool.add(chain, a);
  pool.add(chain, b);
  const fork = Chain.fromSnapshot(chain.snapshot().slice(0, 2));
  fork.mine(carol.address);
  fork.mine(bob.address);
  chain.sync(fork.snapshot());
  pool.reconcile(chain);
  assert.deepEqual(pool.snapshot(), [a]);
  const fresh = chain.payment(bob, alice.address, UNIT);
  pool.add(chain, fresh);
  assert.deepEqual(pool.select(chain), [a, fresh]);
  // If the former branch wins again, the old outpoint must no longer be reserved.
  const old = Chain.fromSnapshot(initial.snapshot());
  old.mine(alice.address);
  old.mine(alice.address);
  chain.sync(old.snapshot());
  pool.reconcile(chain);
  pool.add(chain, b);
  assert.deepEqual(pool.snapshot(), [a, b]);
});

test('selection fits a real block and carries remaining transactions to the next block', () => {
  const { chain, pool } = fixture();
  const count = 150;
  const split = chain.payment(alice, alice.address, 50 * UNIT);
  split.outputs = Array.from({ length: count }, (_, i) => ({
    address: alice.address, value: i === 0 ? 50 * UNIT - count + 1 : 1,
  }));
  split.signature = signBytes(alice.privateKey, signingBytes(split));
  chain.mine(carol.address, [split]);
  const id = txid(split);
  for (const [i, output] of split.outputs.entries()) {
    const tx = {
      publicKey: alice.publicKey, inputs: [id + ':' + i],
      outputs: [{ address: bob.address, value: output.value }],
    };
    tx.signature = signBytes(alice.privateKey, signingBytes(tx));
    pool.add(chain, tx);
  }
  const batch = pool.select(chain);
  assert.ok(batch.length > 0 && batch.length < count && batch.length <= 256);
  assert.ok(bytes(batch) <= 1_000_000 - 1024);
  assert.equal(pool.size, count);
  const block = chain.mine(carol.address, batch);
  assert.ok(blockBytes(block) <= 1_000_000);
  const remainder = pool.select(chain);
  assert.equal(remainder.length, count - batch.length);
  chain.mine(carol.address, remainder);
  pool.reconcile(chain);
  assert.equal(pool.size, 0);
  assert.equal(pool.bytes, 0);
  assert.equal(chain.balance(bob.address), 100 * UNIT);
});
