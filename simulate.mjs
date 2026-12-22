import {
  ACTIVATION_HEIGHT, EPOCH, INITIAL_BITS, TARGET_SECONDS, nextBits,
} from './difficulty.mjs';

// Synthetic block arrivals only. Use the same exponential samples for both
// policies, rounded to the devnet's one-second minimum gap. No blocks are mined.
export function simulate(seed = 202609) {
  let state = seed >>> 0;
  function sample() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return -Math.log((state + 1) / 4294967296);
  }
  const epochs = 100;
  const blocks = new Array(ACTIVATION_HEIGHT);
  let timestamp = 0;
  const results = [];
  for (const rate of [1, 4, 0.25, 256, 1 / 256]) {
    const bitsUsed = [];
    let fixed = 0, adjusted = 0;
    for (let i = 0; i < epochs * EPOCH; ++i) {
      const bits = nextBits(blocks);
      bitsUsed.push(bits);
      const arrival = sample() * TARGET_SECONDS / rate;
      const gap = Math.max(1, Math.round(arrival * 2 ** (bits - INITIAL_BITS)));
      fixed += Math.max(1, Math.round(arrival));
      adjusted += gap;
      timestamp += gap;
      blocks.push({ bits, timestamp });
    }
    results.push({
      rate, firstBits: bitsUsed[0], lastBits: bitsUsed.at(-1),
      minBits: Math.min(...bitsUsed), maxBits: Math.max(...bitsUsed),
      fixedSeconds: fixed / bitsUsed.length, adjustedSeconds: adjusted / bitsUsed.length,
    });
  }
  return { seed, targetSeconds: TARGET_SECONDS, blocksPerPhase: epochs * EPOCH, results };
}

if (import.meta.main) {
  const run = simulate();
  console.log('Simulating block production with seed %d, %d blocks per phase and a target interval of %d seconds.', run.seed, run.blocksPerPhase, run.targetSeconds);
  console.table(run.results.map(row => ({
    'Hash rate multiplier': row.rate, 'Initial bits': row.firstBits, 'Final bits': row.lastBits,
    'Min bits': row.minBits, 'Max bits': row.maxBits,
    'Fixed mean (s)': row.fixedSeconds.toFixed(2), 'Retargeted mean (s)': row.adjustedSeconds.toFixed(2),
  })));
  console.log('The final two phases show what happens at the upper and lower difficulty limits.');
}
