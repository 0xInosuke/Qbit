import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { Chain, GENESIS, UNIT } from '../chain.mjs';
import { loadChain, saveChain, MAX_LEDGER_BYTES } from '../store.mjs';
import { createWallet } from '../wallet.mjs';

function setup(t) {
  const dir = fs.mkdtempSync(join(process.cwd(), '.qbit-store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'ledger.json');
}

test('missing ledgers fail explicitly and a genesis-only ledger round-trips', t => {
  const path = setup(t);
  assert.throws(() => loadChain(path), { code: 'ENOENT' });
  saveChain(path, new Chain());
  assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), [GENESIS]);
  const chain = loadChain(path);
  assert.ok(chain instanceof Chain);
  assert.equal(chain.height, 0);
  assert.equal(chain.tip, GENESIS.hash);
  assert.equal(chain.supply, 0);
  assert.equal(chain.verify(), true);
});

test('restart rebuilds spendable outputs without storing wallets or indexes', t => {
  const path = setup(t);
  const alice = createWallet();
  const bob = createWallet();
  const chain = new Chain();
  chain.mine(alice.address);
  chain.mine(alice.address, [chain.payment(alice, bob.address, UNIT)]);
  saveChain(path, chain);
  const json = fs.readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(json), chain.snapshot());
  assert.doesNotMatch(json, /"privateKey"|PRIVATE KEY|"utxos"/i);
  const restored = loadChain(path);
  assert.equal(restored.tip, chain.tip);
  assert.equal(restored.balance(alice.address), 99 * UNIT);
  assert.equal(restored.balance(bob.address), UNIT);
  restored.mine(alice.address, [restored.payment(bob, alice.address, UNIT)]);
  saveChain(path, restored);
  const again = loadChain(path);
  assert.equal(again.height, 3);
  assert.equal(again.balance(alice.address), 150 * UNIT);
  assert.equal(again.balance(bob.address), 0);
  assert.equal(again.verify(), true);
  assert.deepEqual(fs.readdirSync(dirname(path)), ['ledger.json']);
});

test('load rejects malformed files, false genesis blocks and invalid historical blocks', t => {
  const path = setup(t);
  const blocks = JSON.parse(fs.readFileSync(new URL('../example.json', import.meta.url), 'utf8'));
  blocks[1].reward++;
  for (const invalid of ['[', '[]', '{}', JSON.stringify([{ ...GENESIS, reward: 1 }]),
    JSON.stringify(blocks)]) {
    fs.writeFileSync(path, invalid);
    assert.throws(() => loadChain(path));
  }
  assert.throws(() => loadChain(dirname(path)));
  assert.throws(() => saveChain(dirname(path), new Chain()));
});

test('the 16 MiB limit applies on read and write and preserves the old file', t => {
  const path = setup(t);
  assert.equal(MAX_LEDGER_BYTES, 16 * 1024 * 1024);
  const chain = new Chain();
  saveChain(path, chain);
  const before = fs.readFileSync(path);
  t.mock.method(chain, 'snapshot', () => [' '.repeat(MAX_LEDGER_BYTES)]);
  assert.throws(() => saveChain(path, chain), /16 MiB/);
  assert.deepEqual(fs.readFileSync(path), before);
  fs.truncateSync(path, MAX_LEDGER_BYTES + 1);
  assert.throws(() => loadChain(path), /16 MiB/);
});

test('verification and pre-commit filesystem errors keep the last valid ledger intact', t => {
  const path = setup(t);
  const chain = new Chain();
  saveChain(path, chain);
  const before = fs.readFileSync(path);
  chain.mine(createWallet().address);
  const failVerify = t.mock.method(chain, 'verify', () => false);
  assert.throws(() => saveChain(path, chain), /verification failed/);
  failVerify.mock.restore();
  for (const operation of ['fsyncSync', 'renameSync']) {
    const failure = t.mock.method(fs, operation, () => { throw new Error('I/O error'); });
    assert.throws(() => saveChain(path, chain), /I\/O error/);
    failure.mock.restore();
    assert.deepEqual(fs.readFileSync(path), before);
    assert.deepEqual(fs.readdirSync(dirname(path)), ['ledger.json']);
    assert.equal(loadChain(path).height, 0);
  }
});
