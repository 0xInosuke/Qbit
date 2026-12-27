import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPayment } from '../wallet/payment-wire.mjs';
import { encode, fixture } from '../test-support/payment-fixture.mjs';

const destination = '5220' + '11'.repeat(32);
const change = '5220' + '22'.repeat(32);
const previous = '2a'.repeat(32);

function rejected(record, txid = record?.txid) {
  assert.throws(() => inspectPayment(record, txid), { message: 'Cannot verify the reviewed payment bytes' });
}

test('wire inspection matches reviewed IDs and returns only outpoints, outputs, witness ID and vsize', () => {
  const one = encode(fixture());
  const two = encode(fixture(2, [950_000_000, 349_994_374]));
  const exact = encode(fixture(1, [699_997_176]));
  // Fixed non-witness IDs from the existing review tests.
  assert.equal(one.txid, 'd17c668e742d804acb5f2e9ac10f3266961a5c79631718db2e08ace85196afce');
  assert.equal(two.txid, 'e5bdfc3c15d7d3fd105fbfe62038605115b8eae6e02513da6a750f5a76e3261c');
  assert.equal(exact.txid, '1327ea890e237df015f212f3c9b98afb43c0746675a6a5223320858930037742');
  assert.deepEqual(inspectPayment(one, one.txid), {
    wtxid: one.wtxid,
    inputs: [{ txid: previous, vout: 2 }],
    outputs: [{ sats: 250_000_000, script: destination }, { sats: 449_997_090, script: change }],
    vsize: 1455,
  });
  assert.equal(inspectPayment(two, two.txid).vsize, 2813);
  assert.deepEqual(inspectPayment(exact, exact.txid).outputs, [{ sats: 699_997_176, script: destination }]);
});

test('wire inspection reads every input and enforces input and output count bounds', () => {
  const tx = fixture(73, [330, 331]);
  tx.vin[72].txid = '01' + '00'.repeat(31);
  tx.vin[72].vout = 0x12345678;
  const limit = encode(tx);
  limit.decoded.hex = limit.hex;
  const { inputs } = inspectPayment(limit, limit.txid);
  assert.deepEqual(inputs, tx.vin.map(({ txid, vout }) => ({ txid, vout })));
  limit.decoded.vin[72].txinwitness[1] = 'ff'.repeat(1952);
  rejected(limit);
  for (const invalid of [fixture(0), fixture(74), fixture(1, []), fixture(2, [500, 600, 700])]) {
    rejected(encode(invalid));
  }
});

test('wire inspection rejects mismatched identifiers, bytes, dimensions and decoded fields', () => {
  const record = encode(fixture(2));
  rejected(null);
  rejected(record, record.wtxid);
  for (const edit of [
    r => r.txid = previous, r => r.wtxid = previous, r => r.hex = r.hex.toUpperCase(),
    r => r.hex = r.hex.slice(2), r => r.hex += '00', r => r.decoded.hex = '',
    r => r.decoded.txid = previous, r => r.decoded.hash = previous, r => r.decoded.size++,
    r => r.decoded.weight++, r => r.decoded.vsize++, r => r.decoded.vin.reverse(),
    r => r.decoded.vin[1].vout++, r => r.decoded.vin[0].sequence--,
    r => r.decoded.vin[1].scriptSig.hex = '00', r => r.decoded.vin[0].coinbase = '11',
    r => r.decoded.vin[1].txinwitness.push(''), r => r.decoded.vin[1].txinwitness[0] = 'ff'.repeat(3309),
    r => r.decoded.vout[1].n = 0, r => r.decoded.vout[0].value += 1e-9,
    r => r.decoded.vout[1].scriptPubKey.hex = destination,
  ]) {
    const copy = structuredClone(record);
    edit(copy);
    rejected(copy, record.txid);
  }
});

test('even self-consistent IDs cannot authorize noncanonical or unexpected payment shapes', () => {
  for (const edit of [
    tx => tx.version = 3, tx => tx.locktime = 1, tx => tx.vin[1].sequence = 0xffffffff,
    tx => tx.vin[1].vout = 0xffffffff, tx => tx.vin[1] = tx.vin[0],
    tx => tx.vout[1].scriptPubKey.hex = destination,
    tx => tx.vout[0].scriptPubKey.hex = '5120' + '33'.repeat(32),
    tx => tx.vout[0].value = 329 / 1e8, tx => tx.vout[1].value = 21_000_000,
  ]) {
    const tx = fixture(2);
    edit(tx);
    rejected(encode(tx));
  }
  for (const patch of [{ marker: '0002' }, { witnessHeader: '02fded0d' }, { keyHeader: 'fda107' }]) {
    rejected(encode(fixture(), patch));
  }
});
