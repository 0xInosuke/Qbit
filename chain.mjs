// Qbit devnet v1. All values in consensus code are integer units of 10^-8 Q.
import { createHash } from 'node:crypto';
import { addressOf, signBytes, validAddress, verifyBytes } from './wallet.mjs';
import {
  ACTIVATION_HEIGHT, INITIAL_BITS, meetsTarget, nextBits, validateTimestamp,
} from './difficulty.mjs';

export const NETWORK = 'qchain-devnet-v1';
export const UNIT = 100_000_000;
export const CAP = 21_000_000 * UNIT;
export const INTERVAL = 210_000;
const MAX_BLOCK_BYTES = 1_000_000;
const MAX_ITEMS = 256;
const HASH = /^[a-f0-9]{64}$/;

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

function fields(obj, names) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype &&
    Object.keys(obj).length === names.length &&
    names.every(name => Object.hasOwn(obj, name)), 'Invalid fields');
}

function validValue(n) {
  return Number.isSafeInteger(n) && n > 0 && n <= CAP;
}

export function parseAmount(text) {
  check(typeof text === 'string' && /^(0|[1-9]\d{0,7})(\.\d{1,8})?$/.test(text),
    'Enter a positive number with up to 8 decimal places');
  const [whole, fraction = ''] = text.split('.');
  const n = Number(whole) * UNIT + Number(fraction.padEnd(8, '0'));
  check(validValue(n), 'Amount out of range');
  return n;
}

export function formatAmount(n) {
  check(n === 0 || validValue(n), 'Amount out of range');
  const tail = String(n % UNIT).padStart(8, '0').replace(/0+$/, '');
  return String(Math.floor(n / UNIT)) + (tail ? '.' + tail : '');
}

export function subsidy(height) {
  check(Number.isSafeInteger(height) && height >= 0, 'Invalid block height');
  if (!height) return 0;
  const era = Math.floor((height - 1) / INTERVAL);
  return era >= 33 ? 0 : Math.floor(50 * UNIT / 2 ** era);
}

// Domain-separated JSON tuples with fixed positions. Only ASCII strings, safe
// integers and arrays occur in the encoded data. Object key order is irrelevant.
function encode(domain, ...args) {
  return Buffer.from(JSON.stringify([NETWORK, domain, ...args]));
}

function hash(bytes) {
  const first = createHash('sha256').update(bytes).digest();
  return createHash('sha256').update(first).digest('hex');
}

function body(tx) {
  return [tx.publicKey, tx.inputs, tx.outputs.map(o => [o.address, o.value])];
}

export function signingBytes(tx) {
  return encode('payment', ...body(tx));
}

export function txid(tx) {
  return hash(encode('txid', ...body(tx)));
}

function commitment(transactions) {
  return hash(encode('transactions', transactions.map(tx => [...body(tx), tx.signature])));
}

function header(b) {
  const values = [b.height, b.previous, b.miner, b.reward, b.commitment];
  if (b.height >= ACTIVATION_HEIGHT) values.push(b.timestamp, b.bits);
  return encode('header', ...values);
}

function blockHash(prefix, nonce) {
  const suffix = Buffer.alloc(8);
  suffix.writeBigUInt64BE(BigInt(nonce));
  return hash(Buffer.concat([prefix, suffix]));
}

const genesis = {
  height: 0, previous: '0'.repeat(64), miner: null, reward: 0,
  commitment: commitment([]), transactions: [], nonce: 0,
};
genesis.hash = blockHash(header(genesis), genesis.nonce);
Object.freeze(genesis.transactions);
export const GENESIS = Object.freeze(genesis);
const LEGACY_FIELDS = Object.keys(GENESIS);
const TIMED_FIELDS = [...LEGACY_FIELDS, 'timestamp', 'bits'];

export function blockBytes(block) {
  return Buffer.byteLength(JSON.stringify(block));
}

function list(items, min, max) {
  check(Array.isArray(items) && items.length >= min && items.length <= max, 'Invalid list length');
}

function validateShape(tx) {
  fields(tx, ['publicKey', 'inputs', 'outputs', 'signature']);
  check(typeof tx.publicKey === 'string' && typeof tx.signature === 'string', 'Invalid signature fields');
  list(tx.inputs, 1, MAX_ITEMS);
  list(tx.outputs, 1, MAX_ITEMS);
  for (const input of tx.inputs) {
    check(typeof input === 'string' && /^[0-9a-f]{64}:(0|[1-9]\d{0,2})$/.test(input), 'Invalid input format');
  }
  for (const output of tx.outputs) {
    fields(output, ['address', 'value']);
    check(validAddress(output.address) && validValue(output.value), 'Invalid output address or amount');
  }
}

// Both the mempool and block processing verify the same signed payment.
function stagePayment(tx, utxos, spent, created) {
  const owner = addressOf(tx.publicKey);
  let available = 0;
  for (const input of tx.inputs) {
    const coin = utxos.get(input);
    check(coin && !spent.has(input), 'Input is missing or already spent');
    check(coin.address === owner, 'Input does not belong to the signer');
    spent.add(input);
    available += coin.value;
    check(validValue(available), 'Total input value exceeds the limit');
  }
  const id = txid(tx);
  for (const [i, output] of tx.outputs.entries()) {
    available -= output.value;
    check(available >= 0, 'Outputs exceed inputs');
    created.set(id + ':' + i, output);
  }
  check(available === 0, 'Input and output totals do not match');
  check(verifyBytes(tx.publicKey, signingBytes(tx), tx.signature), 'Invalid transaction signature');
}

// UTXOs created in a block are spendable starting in the next block. Validate
// against the pre-block view, then commit all changes together.
function applyBlock(block, blocks, height, utxos) {
  const parent = blocks[height - 1];
  fields(block, height >= ACTIVATION_HEIGHT ? TIMED_FIELDS : LEGACY_FIELDS);
  check(block.height === parent.height + 1 && block.previous === parent.hash, 'Invalid block link');
  const bits = nextBits(blocks, height);
  if (height >= ACTIVATION_HEIGHT) {
    validateTimestamp(block.timestamp, parent);
    check(block.bits === bits, 'Invalid block difficulty');
  }
  check(validAddress(block.miner) && block.reward === subsidy(block.height), 'Invalid miner address or reward');
  check(Number.isSafeInteger(block.nonce) && block.nonce >= 0 &&
    typeof block.hash === 'string' && HASH.test(block.hash), 'Invalid block header format');
  list(block.transactions, 0, MAX_ITEMS);
  check(blockBytes(block) <= MAX_BLOCK_BYTES, 'Block too large');
  for (const tx of block.transactions) validateShape(tx);
  check(block.commitment === commitment(block.transactions), 'Transaction commitment mismatch');
  check(meetsTarget(block.hash, bits) &&
    block.hash === blockHash(header(block), block.nonce), 'Invalid proof of work');

  const spent = new Set();
  const created = new Map();
  for (const tx of block.transactions) stagePayment(tx, utxos, spent, created);
  if (block.reward > 0) {
    const id = hash(encode('reward', block.height, block.previous, block.miner, block.reward));
    created.set(id + ':0', { address: block.miner, value: block.reward });
  }
  for (const input of spent) utxos.delete(input);
  for (const [key, output] of created) utxos.set(key, output);
}

function replay(blocks) {
  check(Array.isArray(blocks) && blocks.length > 0, 'Missing genesis block');
  const [first] = blocks;
  fields(first, Object.keys(GENESIS));
  for (const key of Object.keys(GENESIS)) {
    if (key === 'transactions') list(first[key], 0, 0);
    else check(first[key] === GENESIS[key], 'Unexpected genesis block');
  }
  const utxos = new Map();
  for (let i = 1; i < blocks.length; ++i) applyBlock(blocks[i], blocks, i, utxos);
  return utxos;
}

export class Chain {
  #blocks = [GENESIS];
  #utxos = new Map();

  // Disk and peer history share the same validation and index rebuilding logic.
  static fromSnapshot(blocks) {
    const candidate = new Chain();
    candidate.#blocks = structuredClone(blocks);
    candidate.#utxos = replay(candidate.#blocks);
    return candidate;
  }

  get height() { return this.#blocks.length - 1; }
  get tip() { return this.#blocks.at(-1).hash; }
  // Block locators need only selected immutable hashes, never the whole ledger.
  hashAt(height) {
    return Number.isSafeInteger(height) && height >= 0 ? this.#blocks[height]?.hash : undefined;
  }
  get nextBits() { return nextBits(this.#blocks); }
  get work() {
    // For a target of 2^(256-bits) - 1, expected work per block is 2^bits.
    let sum = 0n;
    for (let i = 1; i < this.#blocks.length; i++) {
      sum += 1n << BigInt(this.#blocks[i].bits ?? INITIAL_BITS);
    }
    return sum;
  }
  get supply() {
    let sum = 0;
    for (const coin of this.#utxos.values()) sum += coin.value;
    return sum;
  }

  balance(address, reserved = new Set()) {
    check(validAddress(address), 'Invalid address format');
    let sum = 0;
    for (const [id, coin] of this.#utxos) {
      if (coin.address === address && !reserved.has(id)) sum += coin.value;
    }
    return sum;
  }

  validatePayment(tx) {
    validateShape(tx);
    stagePayment(tx, this.#utxos, new Set(), new Map());
    return true;
  }

  payment(wallet, to, value, reserved = new Set()) {
    check(validAddress(to) && validValue(value), 'Invalid recipient address or amount');
    const owner = addressOf(wallet.publicKey);
    const inputs = [];
    let sum = 0;
    for (const [id, coin] of this.#utxos) {
      if (coin.address !== owner || reserved.has(id)) continue;
      inputs.push(id);
      sum += coin.value;
      if (sum >= value) break;
    }
    check(sum >= value, 'Insufficient funds. Mine a block or sync the node first.');
    check(inputs.length <= MAX_ITEMS, 'Too many inputs required. Try a smaller amount.');
    const outputs = [{ address: to, value }];
    if (sum > value) outputs.push({ address: owner, value: sum - value });
    const tx = { publicKey: wallet.publicKey, inputs, outputs };
    return { ...tx, signature: signBytes(wallet.privateKey, signingBytes(tx)) };
  }

  mine(miner, transactions = [], timestamp = undefined) {
    check(validAddress(miner), 'Invalid miner address');
    list(transactions, 0, MAX_ITEMS);
    for (const tx of transactions) validateShape(tx);
    const block = {
      height: this.height + 1, previous: this.tip, miner, reward: subsidy(this.height + 1),
      commitment: commitment(transactions), transactions: structuredClone(transactions), nonce: 0,
    };
    const bits = this.nextBits;
    if (block.height >= ACTIVATION_HEIGHT) {
      const parent = this.#blocks.at(-1);
      const now = Math.floor(Date.now() / 1000);
      block.timestamp = timestamp === undefined ? Math.max(now, (parent.timestamp ?? 0) + 1) : timestamp;
      validateTimestamp(block.timestamp, parent, now);
      block.bits = bits;
    }
    const prefix = header(block);
    for (;;) {
      block.hash = blockHash(prefix, block.nonce);
      if (meetsTarget(block.hash, bits)) break;
      block.nonce++;
    }
    applyBlock(block, this.#blocks, block.height, this.#utxos);
    this.#blocks.push(block);
    return structuredClone(block);
  }

  snapshot(start = 0) { return structuredClone(this.#blocks.slice(start)); }

  verify() {
    const rebuilt = replay(this.#blocks);
    check(rebuilt.size === this.#utxos.size, 'Ledger index mismatch');
    for (const [key, coin] of rebuilt) {
      const local = this.#utxos.get(key);
      check(local?.address === coin.address && local.value === coin.value, 'Ledger index mismatch');
    }
    return true;
  }

  // Replay before comparing work. Keep the current tip on ties, even when
  // the candidate has more blocks at a lower difficulty.
  sync(blocks) {
    const candidate = Chain.fromSnapshot(blocks);
    check(candidate.work > this.work, this.height < ACTIVATION_HEIGHT
      ? 'The peer does not have a longer chain' : 'The peer chain has no more cumulative work than the local chain');
    this.#blocks = candidate.#blocks;
    this.#utxos = candidate.#utxos;
  }
}
