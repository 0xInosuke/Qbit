// Incremental transfer only. Changed histories are still replayed in full,
// and the caller selects the best validated chain by cumulative work.
import { Chain, GENESIS } from './chain.mjs';
import { MAX_LEDGER_BYTES } from './store.mjs';

const MAX_HASHES = 32;
const RECENT = 8;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function makeLocator(chain) {
  const hashes = [];
  let step = 1;
  for (let h = chain.height; h > 0 && hashes.length < MAX_HASHES - 1; h -= step) {
    hashes.push(chain.hashAt(h));
    if (hashes.length >= RECENT) step *= 2;
  }
  hashes.push(GENESIS.hash);
  return hashes.join(',');
}

function parseLocator(locator) {
  if (typeof locator !== 'string' || locator.length > MAX_HASHES * 65 - 1) {
    throw new Error('Block locator is too long or malformed');
  }
  const hashes = locator.split(',');
  if (!hashes.every(hash) || hashes.at(-1) !== GENESIS.hash ||
      new Set(hashes).size !== hashes.length) {
    throw new Error('Invalid block locator');
  }
  return hashes;
}

function checkSize(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_LEDGER_BYTES) {
    throw new Error('Sync data or reconstructed ledger exceeds 16 MiB');
  }
}

// Even genesis contains three 64-digit hashes plus more than 64 bytes of
// structural fields. Cap element count before cloning an untrusted array.
function checkBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length > Math.floor(MAX_LEDGER_BYTES / 256)) {
    throw new Error('Sync block list is invalid or too long');
  }
}

export function buildDelta(chain, locator) {
  const hashes = parseLocator(locator);
  const rank = new Map(hashes.map((value, i) => [value, i]));
  // Start with the guaranteed genesis match. Stop as soon as the requester's
  // tip is found, without copying any transactions in the shared prefix.
  let best = hashes.length - 1;
  let height = 0;
  for (let h = chain.height; h > 0 && best > 0; --h) {
    const i = rank.get(chain.hashAt(h));
    if (i !== undefined && i < best) {
      best = i;
      height = h;
    }
  }
  const delta = { base: hashes[best], tip: chain.tip, blocks: chain.snapshot(height + 1) };
  checkSize(delta);
  return delta;
}

export function applyDelta(chain, delta) {
  if (!delta || Object.getPrototypeOf(delta) !== Object.prototype ||
      Object.keys(delta).length !== 3 ||
      !['base', 'tip', 'blocks'].every(k => Object.hasOwn(delta, k)) ||
      !hash(delta.base) || !hash(delta.tip)) throw new Error('Invalid delta response format');
  const { base, tip, blocks } = delta;
  checkBlocks(blocks);
  if ((blocks.length ? blocks.at(-1)?.hash : base) !== tip) {
    throw new Error('Delta response does not match the advertised tip');
  }
  if (!blocks.length && base === chain.tip) return chain;
  checkSize(delta);
  let height = chain.height;
  while (height >= 0 && chain.hashAt(height) !== base) --height;
  if (height < 0) throw new Error('Delta starting point is missing from the local chain');
  const prefix = chain.snapshot();
  prefix.length = height + 1;
  const candidate = prefix.concat(blocks);
  checkSize(candidate);
  return Chain.fromSnapshot(candidate);
}

export async function fetchDelta(chain, request) {
  const locator = makeLocator(chain);
  let delta;
  try {
    delta = await request('/sync?have=' + locator);
  } catch (error) {
    // Older peers only expose /blocks. A failed validation, timeout or other
    // HTTP error must never silently trigger a second, less specific request.
    if (error?.statusCode !== 404) throw error;
    const blocks = await request('/blocks');
    checkBlocks(blocks);
    checkSize(blocks);
    return Chain.fromSnapshot(blocks);
  }
  if (!locator.split(',').includes(delta?.base)) throw new Error('Peer did not use a starting point offered in this sync request');
  return applyDelta(chain, delta);
}
