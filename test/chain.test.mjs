import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAP, Chain, GENESIS, INTERVAL, UNIT, formatAmount, parseAmount, signingBytes,
  subsidy, txid,
} from '../chain.mjs';
import { createWallet, signBytes } from '../wallet.mjs';

const alice = createWallet();
const bob = createWallet();
const miner = createWallet();

function fundedChain() {
  const chain = new Chain();
  chain.mine(alice.address);
  return chain;
}

test('subsidy halves after each complete interval and rounds down to zero', () => {
  assert.equal(INTERVAL, 210_000);
  assert.equal(subsidy(0), 0);
  assert.equal(subsidy(1), 50 * UNIT);
  assert.equal(subsidy(INTERVAL), 50 * UNIT);
  assert.equal(subsidy(INTERVAL + 1), 25 * UNIT);
  assert.equal(subsidy(33 * INTERVAL), 1);
  assert.equal(subsidy(33 * INTERVAL + 1), 0);
  assert.equal(subsidy(Number.MAX_SAFE_INTEGER), 0);
  let issued = 0;
  for (let era = 0; era < 33; era++) issued += subsidy(era * INTERVAL + 1) * INTERVAL;
  assert.equal(issued, 2_099_999_997_690_000);
  assert.ok(issued < CAP);
  for (const height of [-1, 2.1, NaN, '1']) assert.throws(() => subsidy(height));
});

test('decimal amounts round-trip exactly to eight places within the supply cap', () => {
  assert.equal(UNIT, 100_000_000);
  assert.equal(CAP, 21_000_000 * UNIT);
  assert.equal(parseAmount('0.00000001'), 1);
  assert.equal(parseAmount('21000000.00000000'), CAP);
  assert.equal(formatAmount(0), '0');
  assert.equal(formatAmount(parseAmount('1.01000000')), '1.01');
  for (const n of [1, 9, UNIT - 1, UNIT, UNIT + 1, CAP - 1, CAP]) {
    assert.equal(parseAmount(formatAmount(n)), n);
  }
  for (const invalid of ['0', '0.0', '-1', '.5', '1.', '01', '1e2', ' 1', '1.000000001',
    '21000000.00000001', '99999999', 1, null]) {
    assert.throws(() => parseAmount(invalid));
  }
  for (const n of [-1, 0.1, NaN, Infinity, CAP + 1]) assert.throws(() => formatAmount(n));
});

test('mining, combining UTXOs, making change and spending the exact balance conserve value', () => {
  const chain = new Chain();
  assert.deepEqual(chain.snapshot(), [GENESIS]);
  assert.equal(chain.supply, 0);
  assert.throws(() => chain.payment(alice, bob.address, 1), /Insufficient funds/);
  chain.mine(alice.address);
  chain.mine(alice.address);
  const value = 50 * UNIT + 1;
  const tx = chain.payment(alice, bob.address, value);
  assert.equal(tx.inputs.length, 2);
  assert.deepEqual(tx.outputs, [
    { address: bob.address, value },
    { address: alice.address, value: 100 * UNIT - value },
  ]);
  assert.equal(chain.balance(alice.address), 100 * UNIT);
  const block = chain.mine(miner.address, [tx]);
  assert.equal(chain.balance(alice.address), 100 * UNIT - value);
  assert.equal(chain.balance(bob.address), value);
  assert.equal(chain.balance(miner.address), 50 * UNIT);
  assert.equal(chain.supply, 150 * UNIT);
  const refund = chain.payment(bob, alice.address, value);
  assert.deepEqual(refund.inputs, [txid(tx) + ':0']);
  assert.equal(refund.outputs.length, 1);
  chain.mine(miner.address, [refund]);
  assert.equal(chain.balance(bob.address), 0);
  assert.equal(chain.balance(alice.address), 100 * UNIT);
  assert.equal(chain.supply, 200 * UNIT);
  // The original payment and returned block must not reference internal state.
  tx.outputs[0].value = 1;
  block.transactions[0].signature = '';
  assert.equal(chain.verify(), true);
});

test('reject invalid addresses, values, ambiguous input IDs and unknown fields', () => {
  const chain = fundedChain();
  const tx = chain.payment(alice, bob.address, 1);
  assert.throws(() => chain.mine('invalid'));
  assert.throws(() => chain.balance('invalid'));
  assert.throws(() => chain.payment(alice, 'invalid', 1));
  for (const n of [0, 0.1, 50 * UNIT + 1]) assert.throws(() => chain.payment(alice, bob.address, n));
  assert.throws(() => chain.mine(miner.address, [{ ...tx, extra: true }]), /fields/);
  assert.throws(() => chain.mine(miner.address, [{ ...tx, inputs: [] }]), /list/);
  assert.throws(() => chain.mine(miner.address, [{ ...tx, inputs: [tx.inputs[0] + '0'] }]), /input format/);
  tx.outputs[0].value = -1;
  assert.throws(() => chain.mine(miner.address, [tx]), /output address or amount/);
  assert.equal(chain.height, 1);
});

test('reject duplicate inputs, unknown outputs, competing spends and transaction replay atomically', () => {
  const chain = fundedChain();
  const tx = chain.payment(alice, bob.address, UNIT);
  const other = chain.payment(alice, bob.address, 2 * UNIT);
  const before = chain.snapshot();
  const duplicate = { ...tx, inputs: [...tx.inputs, ...tx.inputs] };
  const missing = { ...tx, inputs: [tx.inputs[0].replace(/:0$/, ':1')] };
  for (const batch of [[duplicate], [missing], [tx, other]]) {
    assert.throws(() => chain.mine(miner.address, batch), /Input is missing or already spent/);
    assert.deepEqual(chain.snapshot(), before);
    assert.equal(chain.verify(), true);
  }
  chain.mine(miner.address, [tx]);
  assert.throws(() => chain.mine(miner.address, [tx]), /Input is missing or already spent/);
  assert.equal(chain.balance(bob.address), UNIT);
  assert.equal(chain.supply, 100 * UNIT);
});

test('same-block outputs are unavailable until the next block', () => {
  const chain = fundedChain();
  const tx = chain.payment(alice, bob.address, UNIT);
  const second = {
    publicKey: bob.publicKey, inputs: [txid(tx) + ':0'],
    outputs: [{ address: alice.address, value: UNIT }],
  };
  second.signature = signBytes(bob.privateKey, signingBytes(second));
  assert.throws(() => chain.mine(miner.address, [tx, second]), /Input is missing or already spent/);
  chain.mine(miner.address, [tx]);
  chain.mine(miner.address, [second]);
  assert.equal(chain.balance(alice.address), 50 * UNIT);
  assert.equal(chain.verify(), true);
});

test('ownership, exact sums and the signed recipient are independently enforced', () => {
  const chain = fundedChain();
  const tx = chain.payment(alice, bob.address, 50 * UNIT);
  const notOwner = { ...tx, publicKey: bob.publicKey };
  notOwner.signature = signBytes(bob.privateKey, signingBytes(notOwner));
  assert.throws(() => chain.mine(miner.address, [notOwner]), /Input does not belong to the signer/);
  for (const delta of [1, -1]) {
    const changed = structuredClone(tx);
    changed.outputs[0].value += delta;
    changed.signature = signBytes(alice.privateKey, signingBytes(changed));
    assert.throws(() => chain.mine(miner.address, [changed]), delta > 0 ? /Outputs exceed inputs/ : /totals do not match/);
  }
  const redirected = structuredClone(tx);
  redirected.outputs[0].address = miner.address;
  assert.throws(() => chain.mine(miner.address, [redirected]), /Invalid transaction signature/);
  assert.throws(() => chain.mine(miner.address, [{ ...tx, signature: '' }]), /Invalid transaction signature/);
  assert.equal(chain.balance(alice.address), 50 * UNIT);
  assert.equal(chain.height, 1);
  assert.equal(chain.verify(), true);
});

test('sync retains a tied tip, replays a longer fork and isolates snapshots', () => {
  const local = fundedChain();
  const remote = new Chain();
  remote.mine(bob.address);
  assert.throws(() => local.sync(remote.snapshot()), /does not have a longer chain/);
  assert.equal(local.balance(alice.address), 50 * UNIT);
  remote.mine(miner.address, [remote.payment(bob, alice.address, 1)]);
  const candidate = JSON.parse(JSON.stringify(remote.snapshot()));
  local.sync(candidate);
  candidate[2].transactions[0].outputs[0].value++;
  assert.equal(local.tip, remote.tip);
  assert.equal(local.balance(alice.address), 1);
  assert.equal(local.balance(bob.address), 50 * UNIT - 1);
  assert.equal(local.supply, 100 * UNIT);
  assert.deepEqual(local.snapshot(), remote.snapshot());
  assert.equal(local.verify(), true);
});

test('invalid longer chains leave both the tip and the UTXO set unchanged', () => {
  const local = fundedChain();
  const remote = new Chain();
  remote.mine(bob.address);
  remote.mine(miner.address, [remote.payment(bob, alice.address, 1)]);
  const before = local.snapshot();
  for (const [mutate, reason] of [
    [blocks => { blocks[0].reward++; }, /genesis block/],
    [blocks => { blocks[2].previous = GENESIS.hash; }, /block link/],
    [blocks => { blocks[2].reward++; }, /reward/],
    [blocks => { blocks[2].transactions[0].signature = ''; }, /Transaction commitment/],
    [blocks => { blocks[2].hash = 'f'.repeat(64); }, /proof of work/],
  ]) {
    const candidate = remote.snapshot();
    mutate(candidate);
    assert.throws(() => local.sync(candidate), reason);
    assert.deepEqual(local.snapshot(), before);
    assert.equal(local.balance(alice.address), 50 * UNIT);
    assert.equal(local.balance(bob.address), 0);
    assert.equal(local.verify(), true);
  }
});
