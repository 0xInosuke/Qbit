import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Chain, GENESIS, UNIT } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';
import { meetsTarget, retarget } from '../difficulty.mjs';
import { simulate } from '../simulate.mjs';

const miner = createWallet().address;
const other = createWallet().address;
const example = JSON.parse(readFileSync(new URL('../example.json', import.meta.url), 'utf8'));
const base = Chain.fromSnapshot(example);
base.mine(miner);
base.mine(miner);

test('legacy headers, example checkpoint and 12-bit work remain valid through height four', () => {
  assert.equal(new Chain().work, 0n);
  assert.equal(base.height, 4);
  assert.equal(base.work, 4n * 4096n);
  assert.equal(base.nextBits, 12);
  const blocks = base.snapshot();
  assert.deepEqual(blocks.slice(0, 3), example);
  assert.equal(blocks[2].hash, '000854c583bc313395e94e76fea575956a83092fd41012dd76cb337d18545794');
  for (const block of blocks) assert.deepEqual(Object.keys(block).sort(), Object.keys(GENESIS).sort());
  blocks[4].bits = 12;
  assert.throws(() => Chain.fromSnapshot(blocks), /fields/);
});

test('targets include partial nibbles and retarget thresholds are inclusive and bounded', () => {
  for (let bits = 9; bits <= 16; ++bits) {
    const limit = 2 ** (16 - bits);
    const hash = value => value.toString(16).padStart(4, '0') + 'f'.repeat(60);
    assert.equal(meetsTarget(hash(limit - 1), bits), true);
    assert.equal(meetsTarget(hash(limit), bits), false);
  }
  assert.equal(retarget(12, 34), 13);
  assert.equal(retarget(12, 35), 12);
  assert.equal(retarget(12, 70), 12);
  assert.equal(retarget(12, 71), 11);
  assert.equal(retarget(16, 5), 16);
  assert.equal(retarget(9, 200), 9);
});

test('activation requires integer timestamps, strict progress and bounded future drift', t => {
  const now = 1_700_000_000;
  t.mock.method(Date, 'now', () => 1000 * now);
  const chain = Chain.fromSnapshot(base.snapshot());
  for (const bad of [0, -1, '123', null, 1.2, NaN, now + 121]) {
    assert.throws(() => chain.mine(miner, [], bad), /timestamps/);
  }
  assert.equal(chain.height, 4);
  assert.equal(chain.mine(miner).timestamp, now);
  assert.throws(() => chain.mine(miner, [], now), /timestamps/);
  assert.equal(chain.mine(miner).timestamp, now + 1);
  assert.equal(chain.mine(miner, [], now + 120).timestamp, now + 120);
  assert.throws(() => chain.mine(miner), /timestamps/);
  assert.equal(chain.verify(), true);
  const blocks = chain.snapshot();
  blocks[7].timestamp++;
  assert.throws(() => Chain.fromSnapshot(blocks), /timestamps/);
});

test('replay verifies timestamp commitment, field set and expected difficulty', () => {
  const chain = Chain.fromSnapshot(base.snapshot());
  chain.mine(miner, [], 1000);
  chain.mine(miner, [], 1001);
  for (const [mutate, reason] of [
    [b => { delete b.timestamp; }, /fields/],
    [b => { delete b.bits; }, /fields/],
    [b => { b.bits = 11; }, /difficulty/],
    [b => { b.bits = '12'; }, /difficulty/],
    [b => { b.timestamp = 1000; }, /timestamps/],
    [b => { b.timestamp = 1002; }, /proof of work/],
  ]) {
    const blocks = chain.snapshot();
    mutate(blocks.at(-1));
    assert.throws(() => Chain.fromSnapshot(blocks), reason);
  }
});

test('each retarget uses exactly six timestamps, skipping the gap between epochs', () => {
  const chain = Chain.fromSnapshot(base.snapshot());
  for (let i = 0; i < 6; ++i) assert.equal(chain.mine(miner, [], 1000 + i * 15).bits, 12);
  assert.equal(chain.nextBits, 11);
  for (let i = 0; i < 6; ++i) assert.equal(chain.mine(miner, [], 5000 + i * 5).bits, 11);
  assert.equal(chain.nextBits, 12);
  assert.equal(chain.mine(miner, [], 5040).bits, 12);
  assert.equal(chain.verify(), true);
});

test('a shorter higher-work branch wins only after full replay, with ties held locally', () => {
  const heavy = Chain.fromSnapshot(base.snapshot());
  const light = Chain.fromSnapshot(base.snapshot());
  for (let i = 0; i < 7; ++i) heavy.mine(miner, [], 1000 + i * 5);
  for (let i = 0; i < 8; ++i) light.mine(other, [], 1000 + i * 20);
  assert.equal(heavy.height, 11);
  assert.equal(light.height, 12);
  assert.equal(heavy.work, 10n * 4096n + 8192n);
  assert.equal(light.work, 10n * 4096n + 2n * 2048n);
  const weaker = light.snapshot();
  assert.throws(() => heavy.sync(weaker), /cumulative work/);
  const bogus = heavy.snapshot();
  bogus.at(-1).bits = 16;
  assert.throws(() => light.sync(bogus), /difficulty/);
  assert.deepEqual(light.snapshot(), weaker);
  light.sync(heavy.snapshot());
  assert.equal(light.tip, heavy.tip);
  assert.equal(light.supply, 11 * 50 * UNIT);
  assert.equal(light.balance(other), 0);
  assert.equal(light.verify(), true);
  const tied = Chain.fromSnapshot(weaker);
  tied.mine(other, [], 1160);
  tied.mine(other, [], 1180);
  assert.equal(tied.work, heavy.work);
  assert.throws(() => heavy.sync(tied.snapshot()), /cumulative work/);
  assert.equal(heavy.height, 11);
});

test('seeded rate shifts move intervals toward target until the difficulty bounds bind', () => {
  const run = simulate();
  assert.deepEqual(run, simulate(run.seed));
  assert.notDeepEqual(run, simulate(run.seed + 1));
  const [, fast, slow, upper, lower] = run.results;
  assert.ok(fast.lastBits > fast.firstBits);
  assert.ok(slow.lastBits < slow.firstBits);
  for (const row of [fast, slow]) {
    assert.ok(Math.abs(row.adjustedSeconds - run.targetSeconds) <
      Math.abs(row.fixedSeconds - run.targetSeconds));
  }
  assert.equal(upper.lastBits, 16);
  assert.equal(lower.lastBits, 9);
  for (const row of run.results) assert.ok(row.minBits >= 9 && row.maxBits <= 16);
});
