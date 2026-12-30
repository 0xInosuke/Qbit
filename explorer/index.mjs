// Index only blocks accepted by Chain. Public summaries can be shared safely
// between lists, detail lookups and address histories.
import { Chain, UNIT, blockBytes, formatAmount, txid } from '../chain.mjs';
import { INITIAL_BITS } from '../difficulty.mjs';
import { addressOf, validAddress } from '../wallet.mjs';

const HISTORY_LIMIT = 25;
const PAGE_LIMIT = 100;
const unit = BigInt(UNIT);

function newest(items, offset, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || offset >= items.length) return [];
  const end = items.length - offset;
  return items.slice(Math.max(0, end - Math.min(limit, PAGE_LIMIT)), end).reverse();
}

// A coin may move many times. Lifetime volume can exceed both total supply
// and the safe integer range, even though individual payments never do.
function volume(value) {
  return String(value / unit) + formatAmount(Number(value % unit)).slice(1);
}

function emptyAccount() {
  return { received: 0n, sent: 0n, mined: 0n, txCount: 0, rewardCount: 0,
    transactions: [], rewards: [] };
}

function remember(list, item) {
  if (list.length === HISTORY_LIMIT) list.shift();
  list.push(item);
}

export class ExplorerIndex {
  #blocks = [];
  #transactions = [];
  #byHash = new Map();
  #records = new WeakMap();
  #byId = new Map();
  #accounts = new Map();

  constructor(chain) {
    this.refresh(chain);
  }

  refresh(chain) {
    if (!(chain instanceof Chain)) throw new TypeError('Expected a verified QBIT chain');
    const tip = this.#blocks.at(-1);
    if (tip && chain.hashAt(tip.height) !== tip.hash) {
      // Truncation or a fork. Discard orphaned balances and lookups together.
      this.#blocks.length = this.#transactions.length = 0;
      this.#byHash.clear();
      this.#byId.clear();
      this.#accounts.clear();
    }
    if (this.#blocks.length <= chain.height) {
      for (const block of chain.snapshot(this.#blocks.length)) this.#indexBlock(block);
    }
    return this;
  }

  get txCount() { return this.#transactions.length; }

  // Bind every request to its block, even if a payment moves during a reorg.
  record(hash, id) {
    const item = this.#byHash.get(hash);
    if (!item) return;
    const block = this.#records.get(item);
    return structuredClone(id === undefined ? block : block.transactions[item.txids.indexOf(id)]);
  }

  blocks(offset = 0, limit = 10) { return newest(this.#blocks, offset, limit); }
  transactions(offset = 0, limit = 10) { return newest(this.#transactions, offset, limit); }

  lookup(query) {
    if (Number.isSafeInteger(query)) query = String(query);
    if (typeof query !== 'string' || query.length > 128) return null;
    const key = query.trim();
    if (/^#?\d{1,16}$/.test(key)) {
      const item = this.#blocks[Number(key.replace(/^#/, ''))];
      return item ? { type: 'block', item } : null;
    }
    if (/^[\da-f]{64}$/i.test(key)) {
      const hash = key.toLowerCase();
      const block = this.#byHash.get(hash);
      if (block) return { type: 'block', item: block };
      const item = this.#byId.get(hash);
      return item ? { type: 'transaction', item } : null;
    }
    if (!validAddress(key)) return null;
    // An unused but valid address has zero balance. Never cache untrusted queries.
    const a = this.#accounts.get(key) ?? emptyAccount();
    return { type: 'address', item: {
      address: key, balance: formatAmount(Number(a.mined + a.received - a.sent)),
      received: volume(a.received), sent: volume(a.sent), mined: volume(a.mined),
      txCount: a.txCount, transactions: a.transactions.toReversed(),
      rewardCount: a.rewardCount, rewards: a.rewards.toReversed(),
    } };
  }

  #account(address) {
    if (!this.#accounts.has(address)) this.#accounts.set(address, emptyAccount());
    return this.#accounts.get(address);
  }

  #indexBlock(block) {
    const { height, hash, previous, miner, reward, nonce, commitment, transactions } = block;
    const txids = transactions.map(tx => this.#indexTransaction(tx, block));
    const item = Object.freeze({
      height, hash, previous, miner, reward: formatAmount(reward),
      bits: height === 0 ? 0 : block.bits ?? INITIAL_BITS,
      nonce, timestamp: block.timestamp ?? null, bytes: blockBytes(block),
      txCount: txids.length, txids: Object.freeze(txids), commitment,
    });
    this.#blocks.push(item);
    this.#byHash.set(hash, item);
    this.#records.set(item, block);
    if (reward > 0) {
      const a = this.#account(miner);
      a.mined += BigInt(reward);
      a.rewardCount++;
      remember(a.rewards, item);
    }
  }

  #indexTransaction(tx, block) {
    const from = addressOf(tx.publicKey);
    const involved = new Set([from]);
    let amount = 0;
    // QBIT has one signer and no fees. Outputs back to the signer are change.
    // Self-payments appear in history with zero transferred between addresses.
    const outputs = tx.outputs.map(({ address, value }) => {
      if (address !== from) {
        amount += value;
        this.#account(address).received += BigInt(value);
        involved.add(address);
      }
      return Object.freeze({ address, value: formatAmount(value) });
    });
    this.#account(from).sent += BigInt(amount);
    const item = Object.freeze({
      id: txid(tx), height: block.height, blockHash: block.hash, timestamp: block.timestamp ?? null,
      from, inputs: Object.freeze([...tx.inputs]), outputs: Object.freeze(outputs),
      amount: formatAmount(amount), bytes: Buffer.byteLength(JSON.stringify(tx)),
    });
    this.#transactions.push(item);
    this.#byId.set(item.id, item);
    for (const address of involved) {
      const a = this.#account(address);
      a.txCount++;
      remember(a.transactions, item);
    }
    return item.id;
  }
}
