// Bitcoin Core 32.1 mainnet reference vectors. The native node validates
// transactions and blocks. Never use this small set of checks to accept a block.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const COIN = 100_000_000n;
export const MAX_MONEY = 21_000_000n * COIN;
export const HALVING_INTERVAL = 210_000;
export const COINBASE_MATURITY = 100;
export const MAX_BLOCK_WEIGHT = 4_000_000;
export const MAX_BLOCK_SIGOPS_COST = 80_000;
export const WITNESS_SCALE_FACTOR = 4;
export const TARGET_SPACING = 600;
export const TARGET_TIMESPAN = 14 * 24 * 60 * 60;
export const RETARGET_INTERVAL = TARGET_TIMESPAN / TARGET_SPACING;
export const MEDIAN_WINDOW = 11;
export const MAX_FUTURE_SECONDS = 2 * 60 * 60;

function unsigned(value, limit, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > limit) throw new RangeError('Invalid ' + name);
  return value;
}

const height = n => unsigned(n, 0x7fffffff, 'block height');
const blockTime = n => unsigned(n, 0xffffffff, 'header timestamp');

// GetBlockSubsidy(0) is 50 BTC. ConnectBlock never connects genesis outputs.
export function subsidySats(blockHeight) {
  const halvings = Math.floor(height(blockHeight) / HALVING_INTERVAL);
  return halvings >= 64 ? 0n : (50n * COIN) >> BigInt(halvings);
}

// Upper bound for the sum of coinbase outputs in a non-genesis block.
// Fees are the sum of input values minus output values of ordinary transactions.
export function coinbaseCeilingSats(blockHeight, fees) {
  if (height(blockHeight) === 0) throw new RangeError('Genesis has a fixed coinbase');
  if (typeof fees !== 'bigint' || fees < 0n || fees > MAX_MONEY) throw new RangeError('Invalid total fees');
  const limit = subsidySats(blockHeight) + fees;
  return limit < MAX_MONEY ? limit : MAX_MONEY;
}

export function coinbaseMature(createdAt, spentAt) {
  const depth = height(spentAt) - height(createdAt);
  return createdAt > 0 && depth >= COINBASE_MATURITY;
}

// Both sizes include the header, transaction count and coinbase transaction.
export function blockWeight(stripped, total) {
  unsigned(total, 0xffffffff, 'serialized size');
  unsigned(stripped, total, 'stripped size');
  return stripped * (WITNESS_SCALE_FACTOR - 1) + total;
}

// Oldest to newest. Before height 11, use every available predecessor.
// GetMedianTimePast chooses the upper middle value for an even count.
export function medianTimePast(times) {
  if (!Array.isArray(times) || !times.length) throw new RangeError('Missing predecessor timestamps');
  const window = Array.from(times.slice(-MEDIAN_WINDOW), blockTime).sort((a, b) => a - b);
  return window[Math.floor(window.length / 2)];
}

export function headerTimeAllowed(candidate, previous, now) {
  unsigned(now, Number.MAX_SAFE_INTEGER - MAX_FUTURE_SECONDS, 'node time');
  return blockTime(candidate) > medianTimePast(previous) && candidate <= now + MAX_FUTURE_SECONDS;
}

// Mainnet GetNextWorkRequired uses 2,016 blocks spanning 2,015 time gaps.
// Compact target conversion, work and difficulty validation stay in Core.
export function retargetWindow(nextHeight) {
  if (!height(nextHeight) || nextHeight % RETARGET_INTERVAL) return null;
  return { first: nextHeight - RETARGET_INTERVAL, last: nextHeight - 1 };
}

export function boundedTimespan(first, last) {
  const elapsed = blockTime(last) - blockTime(first);
  return Math.max(TARGET_TIMESPAN / 4, Math.min(TARGET_TIMESPAN * 4, elapsed));
}

// Check the actual CMainParams section, never an adjacent test-network profile.
// This is a read-only source drift check, separate from runtime tests.
if (import.meta.main) {
  const root = process.argv[2];
  if (!root || process.argv.length !== 3) {
    console.error('Usage: node core/bitcoin-rules.mjs <Bitcoin-Core-32.1-source-directory>');
    process.exitCode = 1;
  } else {
    const read = path => readFileSync(join(root, path), 'utf8');
    const version = read('CMakeLists.txt');
    assert.match(version, /set\(CLIENT_VERSION_MAJOR 32\)/);
    assert.match(version, /set\(CLIENT_VERSION_MINOR 1\)/);
    assert.match(version, /set\(CLIENT_VERSION_IS_RELEASE "true"\)/);
    const main = read('src/kernel/chainparams.cpp').match(/class CMainParams[\s\S]*?\n};/)[0];
    const limits = read('src/consensus/consensus.h');
    const timing = read('src/chain.h');
    const amount = read('src/consensus/amount.h');
    // Only recognize literal decimal factors. Do not evaluate C++ expressions.
    function check(text, name, expected) {
      const m = text.match(new RegExp('\\b' + name + "\\s*[={]\\s*([0-9' *]+?)[};]"));
      assert.ok(m, 'Missing literal value for ' + name);
      const factors = m[1].replaceAll("'", '').split('*');
      const actual = factors.reduce((n, v) => n * BigInt(v.trim()), 1n);
      assert.equal(actual, BigInt(expected), name);
    }
    check(main, 'nSubsidyHalvingInterval', HALVING_INTERVAL);
    check(main, 'nPowTargetSpacing', TARGET_SPACING);
    check(main, 'nPowTargetTimespan', TARGET_TIMESPAN);
    assert.match(main, /consensus\.fPowNoRetargeting = false;/);
    assert.match(main, /consensus\.fPowAllowMinDifficultyBlocks = false;/);
    assert.match(main, /consensus\.powLimit = uint256\{"00000000f{56}"\};/);
    check(amount, 'COIN', COIN);
    check(amount.replace(/\* COIN\}/, '* ' + COIN + '}'), 'MAX_MONEY', MAX_MONEY);
    check(limits, 'COINBASE_MATURITY', COINBASE_MATURITY);
    check(limits, 'MAX_BLOCK_WEIGHT', MAX_BLOCK_WEIGHT);
    check(limits, 'MAX_BLOCK_SIGOPS_COST', MAX_BLOCK_SIGOPS_COST);
    check(limits, 'WITNESS_SCALE_FACTOR', WITNESS_SCALE_FACTOR);
    check(timing, 'nMedianTimeSpan', MEDIAN_WINDOW);
    check(timing, 'MAX_FUTURE_BLOCK_TIME', MAX_FUTURE_SECONDS);
    const validation = read('src/validation.cpp');
    assert.match(validation, /CAmount nSubsidy = 50 \* COIN;/);
    assert.match(validation, /nFees \+ GetBlockSubsidy\(pindex->nHeight,/);
    assert.match(validation, /block\.vtx\[0\]->GetValueOut\(\) > blockReward/);
    assert.match(read('src/consensus/tx_verify.cpp'), /nSpendHeight - coin\.nHeight < COINBASE_MATURITY/);
    assert.match(read('src/consensus/params.h'), /return nPowTargetTimespan \/ nPowTargetSpacing;/);
    console.log('Bitcoin Core 32.1 mainnet reference constants and selected source checks match.');
  }
}
