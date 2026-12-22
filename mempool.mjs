import { txid } from './chain.mjs';

// Policy limits leave room for the block header and JSON framing. The chain
// remains the authority on consensus rules and validates the mined block again.
const MAX_BATCH = 256;
const MAX_BATCH_BYTES = 1_000_000 - 1024;
export const MAX_POOL_ENTRIES = 512;
export const MAX_POOL_WIRE_BYTES = 4_010_000;

export class Mempool {
  #entries = new Map();
  #reserved = new Set();
  #bytes = 0;
  #maxBytes;
  #maxCount;

  constructor({ maxCount = MAX_POOL_ENTRIES, maxBytes = 4_000_000 } = {}) {
    if (![maxCount, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('Mempool limits must be positive integers');
    }
    this.#maxCount = maxCount;
    this.#maxBytes = maxBytes;
  }

  get size() { return this.#entries.size; }
  get bytes() { return this.#bytes; }

  add(chain, tx) {
    if (!tx || Object.getPrototypeOf(tx) !== Object.prototype) throw new Error('Invalid transaction format');
    if (this.size >= this.#maxCount) throw new Error('Mempool is full (transaction limit)');

    const payment = structuredClone(tx);
    const bytes = Buffer.byteLength(JSON.stringify(payment));
    if (bytes + 2 > MAX_BATCH_BYTES) throw new Error('Transaction too large');
    if (this.#bytes + bytes > this.#maxBytes) throw new Error('Mempool is full (byte limit)');
    chain.validatePayment(payment);
    const id = txid(payment);
    if (this.#entries.has(id)) throw new Error('Transaction is already in the mempool');
    if (payment.inputs.some(input => this.#reserved.has(input))) {
      throw new Error('Input conflicts with another transaction in the mempool');
    }

    this.#entries.set(id, { payment, bytes });
    for (const input of payment.inputs) this.#reserved.add(input);
    this.#bytes += bytes;
    return id;
  }

  reconcile(chain) {
    // A new tip may spend an input or invalidate its originating block.
    // Never accept unconfirmed parents, so no descendant tracking is needed.
    for (const [id, { payment, bytes }] of this.#entries) {
      try {
        chain.validatePayment(payment);
      } catch {
        this.#entries.delete(id);
        for (const input of payment.inputs) this.#reserved.delete(input);
        this.#bytes -= bytes;
      }
    }
  }

  // Keep the local arrival order. add() checks the confirmed UTXOs and the
  // signature before reserving inputs, so a bad entry cannot block a later one.
  #importPayments(chain, entries, result) {
    for (let i = 0; i < entries.length; ++i) {
      if (this.size >= this.#maxCount || this.bytes >= this.#maxBytes) {
        result.skipped += entries.length - i;
        break;
      }
      try {
        this.add(chain, entries[i]);
        result.added++;
      } catch {
        result.skipped++;
      }
    }
  }

  merge(chain, entries) {
    // Reject an oversized envelope before changing any local reservations.
    if (!Array.isArray(entries) || entries.length > MAX_POOL_ENTRIES ||
        Buffer.byteLength(JSON.stringify(entries)) > MAX_POOL_WIRE_BYTES) {
      throw new Error('Invalid mempool format or size');
    }
    const result = { added: 0, removed: 0, skipped: 0 };
    this.#importPayments(chain, entries, result);
    return result;
  }

  reorganize(beforeChain, afterChain) {
    const previousSize = this.size;
    this.reconcile(afterChain);
    const result = { added: 0, removed: previousSize - this.size, skipped: 0 };
    if (afterChain.hashAt(beforeChain.height) === beforeChain.tip) return result;
    let common = Math.min(beforeChain.height, afterChain.height);
    while (common > 0 && beforeChain.hashAt(common) !== afterChain.hashAt(common)) --common;
    // Replay only the detached suffix, one block at a time. A payment already
    // confirmed on the winner or conflicting with it has no spendable inputs.
    // Children of a returning payment must wait for that parent to be mined.
    for (const block of beforeChain.snapshot(common + 1)) {
      this.#importPayments(afterChain, block.transactions, result);
    }
    return result;
  }

  select(chain) {
    this.reconcile(chain);
    const selected = [];
    let remaining = MAX_BATCH_BYTES - 2; // Array brackets
    for (const { payment, bytes } of this.#entries.values()) {
      const cost = bytes + (selected.length > 0 ? 1 : 0);
      if (cost > remaining) continue;
      selected.push(payment);
      remaining -= cost;
      if (selected.length === MAX_BATCH) break;
    }
    return structuredClone(selected);
  }

  snapshot() {
    return structuredClone(Array.from(this.#entries.values(), entry => entry.payment));
  }
}
