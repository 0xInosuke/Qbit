import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { Chain, UNIT, txid } from '../chain.mjs';
import { MAX_LEDGER_BYTES, saveChain } from '../store.mjs';
import { createWallet, validAddress } from '../wallet.mjs';
import { ExplorerSource } from '../explorer/source.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(join(process.cwd(), '.qbit-store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  fs.copyFileSync(new URL('../example.json', import.meta.url), ledger);
  return ledger;
}

test('explorer demo mines real blocks and signs transfers with ephemeral test wallets', () => {
  const start = Math.floor(Date.now() / 1000);
  const source = new ExplorerSource();
  assert.equal(source.mode, 'demo');
  assert.equal(source.chain.height, 5);
  assert.equal(source.refresh(), false);
  assert.deepEqual(Object.values(source.labels), ['Alice', 'Bob', 'Carol', 'Dave']);
  const addresses = Object.keys(source.labels);
  assert.ok(addresses.every(validAddress));
  const initial = source.chain.snapshot();
  assert.ok(initial.slice(0, 5).every(b => !Object.hasOwn(b, 'timestamp')));
  assert.ok(initial[5].timestamp >= start && initial[5].timestamp <= Math.floor(Date.now() / 1000));
  assert.deepEqual(initial.slice(1, 5).map(b => b.miner), addresses);
  assert.deepEqual(initial.map(b => b.transactions.length), [0, 0, 1, 2, 1, 2]);
  assert.equal(new Set(initial.flatMap(b => b.transactions.map(txid))).size, 6);
  const mined = source.mine();
  assert.equal(mined.height, 6);
  assert.equal(mined.previous, initial.at(-1).hash);
  assert.equal(mined.hash, source.chain.tip);
  assert.ok(mined.transactions.length > 0);
  const json = JSON.stringify(source.chain.snapshot());
  assert.doesNotMatch(JSON.stringify(source) + json, /privateKey|PRIVATE KEY/);
  const restored = Chain.fromSnapshot(JSON.parse(json));
  assert.equal(restored.tip, mined.hash);
  assert.equal(restored.supply, 300 * UNIT);
  assert.equal(restored.supply, addresses.reduce((sum, a) => sum + restored.balance(a), 0));
});

test('explorer follows a verified file without modifying it and accepts atomic replacement', t => {
  const ledger = fixture(t);
  const original = fs.readFileSync(ledger);
  const source = new ExplorerSource({ ledger });
  assert.equal(source.mode, 'ledger');
  assert.deepEqual(source.labels, {});
  assert.equal(source.chain.height, 2);
  assert.equal(source.refresh(), false);
  assert.throws(() => source.mine(), /read-only/);
  assert.deepEqual(fs.readFileSync(ledger), original);
  const chain = Chain.fromSnapshot(JSON.parse(original));
  chain.mine(createWallet().address);
  saveChain(ledger, chain);
  assert.equal(source.refresh(), true);
  assert.equal(source.chain.tip, chain.tip);
  assert.equal(source.refresh(), false);
  saveChain(ledger, new Chain());
  assert.equal(source.refresh(), true);
  assert.equal(source.chain.height, 0);
});

test('a demo seed preserves the old tip and funds fresh wallets without rewriting the seed', t => {
  const seed = fixture(t);
  const old = Chain.fromSnapshot(JSON.parse(fs.readFileSync(seed)));
  old.mine(createWallet().address);
  saveChain(seed, old);
  const before = fs.readFileSync(seed);
  const source = new ExplorerSource({ seed });
  assert.equal(source.mode, 'demo');
  assert.equal(source.chain.tip, old.tip);
  assert.deepEqual(source.chain.snapshot(), old.snapshot());
  for (const address of Object.keys(source.labels)) assert.equal(source.chain.balance(address), 0);
  const first = source.mine();
  assert.equal(first.height, 4);
  assert.equal(first.previous, old.tip);
  assert.equal(first.transactions.length, 0);
  const second = source.mine();
  assert.equal(second.transactions.length, 1);
  assert.equal(source.refresh(), false);
  assert.equal(source.chain.verify(), true);
  assert.deepEqual(fs.readFileSync(seed), before);
  assert.throws(() => new ExplorerSource({ ledger: seed, seed }), /either/);
  fs.writeFileSync(seed, 'invalid');
  assert.throws(() => new ExplorerSource({ seed }), /verify the demo seed/);
});

test('explorer retains its last verified ledger through read errors, then recovers', t => {
  const ledger = fixture(t);
  const source = new ExplorerSource({ ledger });
  const good = source.chain;
  const malformed = good.snapshot();
  malformed[2].reward++;
  const error = { message: 'Could not read and verify the selected ledger' };
  for (const bad of [JSON.stringify(malformed), 'private-file-content']) {
    fs.writeFileSync(ledger, bad);
    assert.throws(() => source.refresh(), error);
    assert.equal(source.chain, good);
    assert.throws(() => new ExplorerSource({ ledger }), error);
  }
  fs.truncateSync(ledger, MAX_LEDGER_BYTES + 1);
  assert.throws(() => source.refresh(), error);
  fs.unlinkSync(ledger);
  assert.throws(() => source.refresh(), error);
  assert.equal(source.chain, good);
  assert.throws(() => new ExplorerSource({ ledger: '' }), /ledger path/);
  saveChain(ledger, good);
  assert.equal(source.refresh(), true);
  assert.equal(source.chain.tip, good.tip);
});
