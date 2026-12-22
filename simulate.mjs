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
  console.log('模拟出块，种子 %d，每阶段 %d 块，目标间隔 %d 秒。', run.seed, run.blocksPerPhase, run.targetSeconds);
  console.table(run.results.map(row => ({
    '算力倍数': row.rate, '起始位数': row.firstBits, '结束位数': row.lastBits,
    '最低位数': row.minBits, '最高位数': row.maxBits,
    '固定难度平均秒数': row.fixedSeconds.toFixed(2), '调整后平均秒数': row.adjustedSeconds.toFixed(2),
  })));
  console.log('最后两个阶段模拟触及难度上下限时的表现。');
}
