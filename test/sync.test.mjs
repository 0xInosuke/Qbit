import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Chain, GENESIS } from '../chain.mjs';
import { MAX_LEDGER_BYTES } from '../store.mjs';
import { applyDelta, buildDelta, fetchDelta, makeLocator } from '../sync.mjs';

const example = JSON.parse(readFileSync(new URL('../example.json', import.meta.url), 'utf8'));
const start = () => Chain.fromSnapshot(example);
const miner = example[1].miner;
const unknown = 'f'.repeat(64);
const genesis = GENESIS.hash;

test('locators sample recent ancestors then exponential gaps, always ending at genesis', () => {
  const chain = new Chain();
  assert.equal(makeLocator(chain), genesis);
  const tall = { height: 65000, hashAt: h => h.toString(16).padStart(64, '0') };
  const parts = makeLocator(tall).split(',');
  assert.ok(parts.length <= 32);
  assert.equal(parts.at(-1), genesis);
  assert.deepEqual(parts.slice(0, 11).map(item => tall.height - parseInt(item, 16)),
    [0, 1, 2, 3, 4, 5, 6, 7, 9, 13, 21]);
  assert.deepEqual(buildDelta(chain, makeLocator(tall)), { base: genesis, tip: genesis, blocks: [] });
  for (const bad of [null, '', [], unknown, 'x,' + genesis, genesis + ',' + genesis,
    unknown.toUpperCase() + ',' + genesis, ',' + genesis, genesis + ',', 'a'.repeat(2080)]) {
    assert.throws(() => buildDelta(chain, bad), /locator/);
  }
});

test('initial synchronization omits genesis and subsequent responses only send new blocks', async () => {
  const a = start();
  const empty = new Chain();
  const first = buildDelta(a, makeLocator(empty));
  assert.deepEqual(first, { base: genesis, tip: a.tip, blocks: example.slice(1) });
  const b = applyDelta(empty, first);
  assert.deepEqual(b.snapshot(), example);
  assert.equal(empty.height, 0);
  first.blocks[0].reward++;
  assert.deepEqual(b.snapshot(), a.snapshot());
  const next = a.mine(miner);
  const c = await fetchDelta(b, async path => {
    assert.equal(path, '/sync?have=' + makeLocator(b));
    const delta = buildDelta(a, path.slice('/sync?have='.length));
    assert.deepEqual(delta.blocks, [next]);
    assert.ok(JSON.stringify(delta).length < JSON.stringify(a.snapshot()).length);
    return delta;
  });
  assert.deepEqual(c.snapshot(), a.snapshot());
  assert.deepEqual(b.snapshot(), example);
  assert.notEqual(c, a);
  assert.notEqual(c, b);
});

test('same-tip reply is empty and never clones or replays the local history', t => {
  const a = start();
  const b = start();
  t.mock.method(b, 'snapshot', () => assert.fail('unchanged chain should not be copied'));
  const delta = buildDelta(a, makeLocator(b));
  assert.deepEqual(delta, { base: b.tip, tip: b.tip, blocks: [] });
  assert.equal(applyDelta(b, delta), b);
  assert.throws(() => applyDelta(b, { ...delta, tip: unknown }), /tip/);
  assert.throws(() => applyDelta(b, { base: unknown, tip: unknown, blocks: [] }), /starting point/);
});

test('a sparse locator selects the newest advertised ancestor when the fork point is omitted', async () => {
  const local = start();
  while (local.height < 15) local.mine(miner, [], 1000 + local.height * 20);
  const old = local.snapshot();
  const remote = Chain.fromSnapshot(old.slice(0, 8));
  remote.mine(miner, [], old[7].timestamp + 10);
  const locator = makeLocator(local);
  assert.ok(!locator.includes(old[7].hash));
  const delta = buildDelta(remote, locator);
  assert.equal(delta.base, old[6].hash);
  assert.deepEqual(delta.blocks, remote.snapshot().slice(7));
  const candidate = applyDelta(local, delta);
  assert.deepEqual(candidate.snapshot(), remote.snapshot());
  assert.ok(candidate.work < local.work);
  assert.deepEqual(local.snapshot(), old);
  const unrequested = { ...delta, base: old[7].hash, blocks: delta.blocks.slice(1) };
  await assert.rejects(fetchDelta(local, async () => unrequested), /starting point/);
  const behind = buildDelta(new Chain(), locator);
  assert.equal(applyDelta(local, behind).height, 0);
  assert.deepEqual(local.snapshot(), old);
});

test('invalid anchors, claims, links and signed payments cannot change the local chain', () => {
  const local = Chain.fromSnapshot(example.slice(0, 2));
  const before = local.snapshot();
  const good = buildDelta(start(), makeLocator(local));
  const bad = structuredClone(good);
  bad.blocks[0].transactions[0].outputs[0].value++;
  assert.throws(() => applyDelta(local, bad), /commitment/);
  assert.throws(() => applyDelta(local, { ...good, base: genesis }), /link/);
  for (const delta of [null, [], {}, { ...good, extra: true }, { ...good, blocks: null },
    { ...good, base: 'x' }, { ...good, base: unknown }, { ...good, tip: unknown },
    { ...good, blocks: [] }, { ...good, blocks: [null] }]) {
    assert.throws(() => applyDelta(local, delta));
  }
  assert.deepEqual(local.snapshot(), before);
  assert.ok(local.verify());
});

test('response and reassembled ledger each have a 16 MiB ceiling', async () => {
  const local = start();
  const delta = { base: local.tip, tip: unknown, blocks: [{ hash: unknown, data: '' }] };
  const size = Buffer.byteLength(JSON.stringify(delta));
  delta.blocks[0].data = 'x'.repeat(MAX_LEDGER_BYTES - size);
  // This response fits exactly, but stitching it to the existing prefix cannot.
  assert.throws(() => applyDelta(local, delta), /16 MiB/);
  delta.blocks[0].data += 'x';
  assert.throws(() => applyDelta(local, delta), /16 MiB/);
  assert.throws(() => applyDelta(local, { ...delta, blocks: Array(65537) }), /list/);
  await assert.rejects(fetchDelta(local, async path => {
    if (path !== '/blocks') throw Object.assign(new Error('old peer'), { statusCode: 404 });
    return [GENESIS, ...delta.blocks];
  }), /16 MiB/);
  assert.deepEqual(local.snapshot(), example);
});

test('only a missing sync route permits the fully validated legacy fallback', async () => {
  const local = new Chain();
  const calls = [];
  const fallback = blocks => async path => {
    calls.push(path);
    if (path === '/blocks') return blocks;
    throw Object.assign(new Error('no sync'), { statusCode: 404 });
  };
  const result = await fetchDelta(local, fallback(example));
  assert.deepEqual(calls, ['/sync?have=' + genesis, '/blocks']);
  assert.deepEqual(result.snapshot(), example);
  await assert.rejects(fetchDelta(local, fallback([{ ...GENESIS, reward: 1 }])), /genesis/);
  for (const response of [() => example, () => ({ base: genesis, tip: unknown, blocks: [] }),
    () => { throw Object.assign(new Error('busy'), { statusCode: 503 }); },
    () => { throw new Error('timeout'); }]) {
    const attempts = [];
    await assert.rejects(fetchDelta(local, async path => {
      attempts.push(path);
      return response();
    }));
    assert.deepEqual(attempts, ['/sync?have=' + genesis]);
  }
  assert.equal(local.height, 0);
});
