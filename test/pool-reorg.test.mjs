import assert from 'node:assert/strict';
import test from 'node:test';
import { Chain, UNIT } from '../chain.mjs';
import { MAX_POOL_ENTRIES, MAX_POOL_WIRE_BYTES, Mempool } from '../mempool.mjs';
import { createWallet } from '../wallet.mjs';

const [alice, bob, carol, dave, erin] = Array.from({ length: 5 }, () => createWallet());
const base = new Chain();
for (const owner of [alice, bob, carol, dave]) base.mine(owner.address);
const [a, b, c, d] = [alice, bob, carol, dave].map(owner => base.payment(owner, erin.address, UNIT));
const otherA = base.payment(alice, bob.address, 2 * UNIT);
const otherC = base.payment(carol, bob.address, 3 * UNIT);
const branch = () => Chain.fromSnapshot(base.snapshot());
const bytes = value => Buffer.byteLength(JSON.stringify(value));

test('relay validates each payment separately without displacing local payments or reserving bad inputs', () => {
  const pool = new Mempool();
  pool.add(base, a);
  const altered = structuredClone(b);
  altered.outputs[0].address = dave.address;
  const wire = structuredClone([null, altered, otherA, b, b, a, c]);
  assert.deepEqual(pool.merge(base, wire), { added: 2, removed: 0, skipped: 5 });
  wire[3].inputs.length = 0;
  assert.deepEqual(pool.snapshot(), [a, b, c]);
  assert.equal(pool.bytes, bytes(a) + bytes(b) + bytes(c));
  assert.deepEqual(pool.merge(base, pool.snapshot()), { added: 0, removed: 0, skipped: 3 });
  assert.deepEqual(pool.merge(base, []), { added: 0, removed: 0, skipped: 0 });
});

test('relay enforces wire limits atomically including UTF-8 framing, then applies independent local limits', () => {
  const pool = new Mempool({ maxCount: 2 });
  pool.add(base, a);
  const full = [b, 'x'.repeat(MAX_POOL_WIRE_BYTES - bytes([b, '']))];
  const oversized = [b, full[1].slice(2) + '€'];
  assert.equal(bytes(oversized), MAX_POOL_WIRE_BYTES + 1);
  for (const bad of [null, { entries: [b] }, [b, ...Array(MAX_POOL_ENTRIES).fill(null)], oversized]) {
    assert.throws(() => pool.merge(base, bad), /format or size/);
    assert.deepEqual(pool.snapshot(), [a]);
  }
  assert.deepEqual(pool.merge(base, full), { added: 1, removed: 0, skipped: 1 });
  assert.deepEqual(pool.merge(base, [c, d]), { added: 0, removed: 0, skipped: 2 });
  assert.deepEqual(pool.snapshot(), [a, b]);

  const limit = new Mempool({ maxBytes: bytes(c) });
  const payload = [...Array(MAX_POOL_ENTRIES - 1).fill(null), c];
  assert.deepEqual(limit.merge(base, payload), { added: 1, removed: 0, skipped: MAX_POOL_ENTRIES - 1 });
  assert.deepEqual(limit.merge(base, [d]), { added: 0, removed: 0, skipped: 1 });
  assert.deepEqual(limit.snapshot(), [c]);
});

test('reorg returns eligible payments only, skipping repeats, spent inputs and unconfirmed children', () => {
  const old = branch();
  old.mine(erin.address, [a, b]);
  const child = old.payment(alice, bob.address, UNIT);
  old.mine(erin.address, [c, child]);
  const stale = old.payment(erin, dave.address, UNIT);
  const pool = new Mempool();
  pool.add(old, stale);
  pool.add(old, d);

  const winner = branch();
  winner.mine(bob.address, [b, otherC]);
  winner.mine(bob.address);
  winner.mine(bob.address);
  assert.deepEqual(pool.reorganize(old, winner), { added: 1, removed: 1, skipped: 3 });
  assert.deepEqual(pool.snapshot(), [d, a]);
  assert.equal(pool.bytes, bytes(d) + bytes(a));
  assert.deepEqual(pool.merge(winner, [b, child, otherC, stale]), { added: 0, removed: 0, skipped: 4 });
  winner.mine(bob.address, pool.select(winner));
  pool.reconcile(winner);
  assert.equal(pool.bytes, 0);
  assert.deepEqual(pool.merge(winner, [child]), { added: 1, removed: 0, skipped: 0 });
});

test('reorg respects existing reservations, block order and byte and count limits', () => {
  const old = branch();
  old.mine(erin.address, [b, a]);
  old.mine(erin.address, [c]);
  const winner = branch();
  for (let i = 0; i < 3; ++i) winner.mine(bob.address);
  for (const options of [{ maxCount: 3 }, { maxBytes: bytes(d) + bytes(b) + bytes(a) }]) {
    const pool = new Mempool(options);
    pool.add(old, d);
    assert.deepEqual(pool.reorganize(old, winner), { added: 2, removed: 0, skipped: 1 });
    assert.deepEqual(pool.snapshot(), [d, b, a]);
  }
  // A cache written before either branch was confirmed can contain a competing
  // spend. Keep it if valid against the winner.
  const local = new Mempool();
  local.add(base, otherA);
  assert.deepEqual(local.reorganize(old, winner), { added: 2, removed: 0, skipped: 1 });
  assert.deepEqual(local.snapshot(), [otherA, b, c]);
});

test('ties, extensions and a common prefix with payments never requeue confirmed history', () => {
  const pool = new Mempool();
  const initial = branch();
  pool.add(initial, a);
  pool.add(initial, b);
  const next = branch();
  next.mine(erin.address, [a]);
  assert.deepEqual(pool.reorganize(initial, next), { added: 0, removed: 1, skipped: 0 });
  const unchanged = { added: 0, removed: 0, skipped: 0 };
  assert.deepEqual(pool.reorganize(next, next), unchanged);
  const winner = Chain.fromSnapshot(next.snapshot());
  next.mine(carol.address);
  winner.mine(dave.address);
  winner.mine(dave.address);
  assert.deepEqual(pool.reorganize(next, winner), unchanged);
  assert.deepEqual(pool.snapshot(), [b]);
});
