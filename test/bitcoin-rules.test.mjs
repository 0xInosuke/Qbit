import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COIN, MAX_MONEY, HALVING_INTERVAL, COINBASE_MATURITY, MAX_BLOCK_WEIGHT,
  MAX_BLOCK_SIGOPS_COST, TARGET_SPACING, TARGET_TIMESPAN, RETARGET_INTERVAL,
  MEDIAN_WINDOW, MAX_FUTURE_SECONDS, subsidySats, coinbaseMature,
  coinbaseCeilingSats, blockWeight, medianTimePast, headerTimeAllowed,
  retargetWindow, boundedTimespan,
} from '../core/bitcoin-rules.mjs';

test('Bitcoin subsidies change at exact height multiples and end at height 6,930,000', () => {
  assert.equal(COIN, 100_000_000n);
  assert.equal(HALVING_INTERVAL, 210_000);
  for (const [height, expected] of [
    [0, 5_000_000_000n], [1, 5_000_000_000n], [150, 5_000_000_000n],
    [209_999, 5_000_000_000n], [210_000, 2_500_000_000n],
    [419_999, 2_500_000_000n], [420_000, 1_250_000_000n],
    [839_999, 625_000_000n], [840_000, 312_500_000n],
    [1_049_999, 312_500_000n], [1_050_000, 156_250_000n],
    [6_929_999, 1n], [6_930_000, 0n], [13_440_000, 0n],
  ]) assert.equal(subsidySats(height), expected, 'height ' + height);
  for (const bad of [-1, 0.01, 2 ** 31, NaN, '10']) assert.throws(() => subsidySats(bad), RangeError);
});

test('Bitcoin Core subsidy_limit_test includes genesis in nominal issuance only', () => {
  // Same 1,000-height sampling as src/test/validation_tests.cpp.
  let nominal = 0n;
  for (let h = 0; h < 14_000_000; h += 1_000) nominal += 1_000n * subsidySats(h);
  assert.equal(nominal, 2_099_999_997_690_000n);
  assert.equal(nominal - subsidySats(0), 2_099_994_997_690_000n);
  assert.ok(nominal < MAX_MONEY);
  assert.equal(coinbaseMature(0, 1_000_000), false);
  assert.throws(() => coinbaseCeilingSats(0, 0n), /Genesis/);
});

test('Coinbase maturity uses the difference between creating and spending block heights', () => {
  assert.equal(COINBASE_MATURITY, 100);
  assert.equal(coinbaseMature(1, 1), false);
  assert.equal(coinbaseMature(1, 100), false);
  assert.equal(coinbaseMature(1, 101), true);
  assert.equal(coinbaseMature(210_000, 210_099), false);
  assert.equal(coinbaseMature(210_000, 210_100), true);
});

test('Coinbase output ceiling includes exact fees and still applies after subsidy exhaustion', () => {
  const fees = 12_345n;
  assert.equal(coinbaseCeilingSats(840_000, fees), 312_512_345n);
  assert.equal(coinbaseCeilingSats(6_930_000, fees), fees);
  assert.equal(coinbaseCeilingSats(6_930_000, 0n), 0n);
  assert.equal(coinbaseCeilingSats(1, MAX_MONEY), MAX_MONEY);
  for (const bad of [-1n, MAX_MONEY + 1n, 1.3, 1000]) {
    assert.throws(() => coinbaseCeilingSats(1, bad), RangeError);
  }
});

test('BIP141 weight counts stripped bytes four times and witness bytes once', () => {
  assert.equal(MAX_BLOCK_WEIGHT, 4_000_000);
  assert.equal(MAX_BLOCK_SIGOPS_COST, 80_000);
  assert.equal(blockWeight(1_000_000, 1_000_000), MAX_BLOCK_WEIGHT);
  assert.equal(blockWeight(500_000, 2_500_000), MAX_BLOCK_WEIGHT);
  assert.equal(blockWeight(500_000, 2_500_001), MAX_BLOCK_WEIGHT + 1);
  assert.equal(blockWeight(500_001, 2_500_001), MAX_BLOCK_WEIGHT + 4);
  assert.throws(() => blockWeight(200, 199), RangeError);
});

test('Mainnet retarget boundaries cover 2,016 headers and clamp the observed span', () => {
  assert.equal(TARGET_SPACING, 600);
  assert.equal(TARGET_TIMESPAN, 1_209_600);
  assert.equal(RETARGET_INTERVAL, 2016);
  for (const h of [0, 1, 2015, 2017]) assert.equal(retargetWindow(h), null);
  assert.deepEqual(retargetWindow(2016), { first: 0, last: 2015 });
  assert.deepEqual(retargetWindow(4032), { first: 2016, last: 4031 });
  assert.equal(boundedTimespan(2, 1), 302_400);
  assert.equal(boundedTimespan(0, 302_399), 302_400);
  assert.equal(boundedTimespan(0, 2015 * 600), 1_209_000);
  assert.equal(boundedTimespan(0, 4_838_401), 4_838_400);
});

test('Header time must exceed median time past and may lead the local clock by at most two hours', () => {
  const previous = [200, 200, 101, 103, 102, 104, 105, 107, 106, 108, 109, 111, 110];
  assert.equal(MEDIAN_WINDOW, 11);
  assert.equal(MAX_FUTURE_SECONDS, 7200);
  assert.equal(medianTimePast(previous), 106);
  assert.equal(medianTimePast([104, 101, 102, 103]), 103);
  assert.equal(headerTimeAllowed(106, previous, 120), false);
  assert.equal(headerTimeAllowed(107, previous, 120), true);
  assert.equal(headerTimeAllowed(7320, previous, 120), true);
  assert.equal(headerTimeAllowed(7321, previous, 120), false);
  assert.throws(() => medianTimePast([]), RangeError);
  assert.throws(() => headerTimeAllowed(2 ** 32, previous, 120), RangeError);
});
