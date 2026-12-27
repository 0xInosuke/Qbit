import { lstatSync } from 'node:fs';
import { Chain, UNIT, blockBytes } from '../chain.mjs';
import { loadChain, MAX_LEDGER_BYTES } from '../store.mjs';
import { createWallet } from '../wallet.mjs';

const NAMES = ['Alice', 'Bob', 'Carol', 'Dave'];
const CENTS = [250, 725, 50, 400, 125, 75, 375, 600, 950];
export const DEMO_LIMIT = 10_000;
// Includes the JSON separator and the maximum-width numeric fields of a demo block.
const HEADER_BUDGET = 512;

// A changed inode detects atomic replacement even when size and mtime match.
function revision(path) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile()) throw new Error('Expected a regular ledger file');
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

export class ExplorerSource {
  #chain;
  #ledger;
  #revision;
  #wallets;
  #bytes;

  constructor({ ledger, seed } = {}) {
    if (ledger !== undefined) {
      if (seed !== undefined) throw new Error('Choose either a read-only ledger or a demo seed');
      if (typeof ledger !== 'string' || !ledger.trim()) throw new Error('Specify a ledger path');
      this.#ledger = ledger;
      this.labels = Object.freeze({});
      this.refresh();
      return;
    }

    try {
      this.#chain = seed === undefined ? new Chain() : loadChain(seed);
    } catch {
      throw new Error('Could not read and verify the demo seed');
    }
    this.#bytes = Buffer.byteLength(JSON.stringify(this.#chain.snapshot()));
    this.#wallets = NAMES.map(() => createWallet());
    this.labels = Object.freeze(Object.fromEntries(this.#wallets.map((w, i) => [w.address, NAMES[i]])));
    if (seed !== undefined) return;
    // Mine the initial history through the same path as subsequent blocks.
    for (let i = 0; i < 5; i++) this.mine();
  }

  get mode() { return this.#ledger === undefined ? 'demo' : 'ledger'; }
  get chain() { return this.#chain; }

  refresh() {
    if (this.mode === 'demo') return false;
    try {
      const next = revision(this.#ledger);
      if (next === this.#revision) return false;
      const candidate = loadChain(this.#ledger);
      if (revision(this.#ledger) !== next) throw new Error('Ledger changed during verification');
      // Follow the file, including a valid replacement branch or truncation.
      this.#chain = candidate;
      this.#revision = next;
      return true;
    } catch {
      // Keep the previous verified snapshot. Never return a local path or file contents.
      throw new Error('Could not read and verify the selected ledger');
    }
  }

  mine() {
    if (this.mode !== 'demo') throw new Error('Mining is disabled in read-only ledger mode');
    const height = this.#chain.height + 1;
    if (height > DEMO_LIMIT) throw new Error('Demo block limit reached. Restart to begin a new chain.');
    const room = MAX_LEDGER_BYTES - this.#bytes - HEADER_BUDGET;
    if (room < 0) throw new Error('The demo ledger has reached its 16 MiB limit');
    const wallets = this.#wallets;
    const miner = wallets[(height - 1) % wallets.length];
    const payments = [];
    // Fewer than 1,150 payments in 10,000 blocks keeps the public export under
    // 16 MiB. Every input spends an earlier reward or one of at most two outputs.
    if (height > 1 && (height <= 256 || height % 13 === 0)) {
      const count = height <= 256 && height % 2 ? 2 : 1;
      for (let i = 0; i < count; ++i) {
        // A seeded chain has no keys for historical rewards. Only spend funds
        // earned by these fresh wallets, with distinct senders per block.
        const sender = wallets[(height - 2 - i) % wallets.length];
        const value = CENTS[(height - 2 + i * 3) % CENTS.length] * (UNIT / 100);
        if (this.#chain.balance(sender.address) < value) continue;
        payments.push(this.#chain.payment(sender, miner.address, value));
      }
    }
    if (Buffer.byteLength(JSON.stringify(payments)) > room) payments.length = 0;
    const block = this.#chain.mine(miner.address, payments);
    this.#bytes += blockBytes(block) + 1;
    return block;
  }
}
