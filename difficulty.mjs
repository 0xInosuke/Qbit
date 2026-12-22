// Qbit local devnet parameters. "bits" counts leading zero bits, unlike
// Bitcoin's compact target encoding. Genesis carries no work.
export const ACTIVATION_HEIGHT = 5;
export const INITIAL_BITS = 12;
export const MIN_BITS = 9;
export const MAX_BITS = 16;
export const TARGET_SECONDS = 10;
export const FUTURE_DRIFT = 120;
export const EPOCH = 6;

// Six timestamps measure five gaps. Keep the difficulty unchanged for
// 35–70 seconds inclusive. Change at most one bit per completed epoch.
export function retarget(bits, elapsed) {
  const target = (EPOCH - 1) * TARGET_SECONDS;
  if (elapsed * 10 < target * 7) return Math.min(bits + 1, MAX_BITS);
  if (elapsed * 10 > target * 14) return Math.max(bits - 1, MIN_BITS);
  return bits;
}

// During replay, only ancestors of the block at height are trusted.
// At heights 11, 17, ... use the previous non-overlapping epoch.
export function nextBits(blocks, height = blocks.length) {
  const count = height - ACTIVATION_HEIGHT;
  if (count < EPOCH) return INITIAL_BITS;
  const last = blocks[height - 1];
  if (count % EPOCH !== 0) return last.bits;
  return retarget(last.bits, last.timestamp - blocks[height - EPOCH].timestamp);
}

export function validateTimestamp(timestamp, parent, now = Math.floor(Date.now() / 1000)) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= (parent.timestamp ?? 0) ||
      timestamp > now + FUTURE_DRIFT) {
    throw new Error('Block timestamps must increase by at least one second and cannot be more than 120 seconds ahead of local time');
  }
}

// The caller supplies a validated 64-digit hex hash and consensus-derived bits.
// The highest possible difficulty is 16, so only the first 16 bits are needed.
export function meetsTarget(hash, bits) {
  return Number.parseInt(hash.slice(0, 4), 16) < 2 ** (16 - bits);
}
