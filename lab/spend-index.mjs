// The wallet-free miner follows the original receipt and its later spend
// through one index. A pool-only change should need no block downloads.
import assert from 'node:assert/strict';
import { NativeIndex } from '../native/index.mjs';
import { receipt } from '../native/receipt.mjs';

const checkpoints = [
  { height: 101, pending: 1, spending: false, reads: 102 },
  { height: 102, pending: 0, spending: false, reads: 1 },
  { height: 102, pending: 1, spending: true, reads: 0 },
  { height: 103, pending: 0, spending: true, reads: 1 },
  { height: 104, pending: 1, spending: true, reads: 2 },
  { height: 105, pending: 0, spending: true, reads: 1 },
];

// Check both lookups. The old confirmation must disappear by hash, and
// its height must resolve to the first of two coinbase-only replacements.
function replacementTip(index, creditBlock, orphan) {
  assert.equal(index.view({ q: orphan }).type, 'missing');
  let previous = creditBlock;
  for (const height of [103, 104]) {
    const { item, transactions } = index.view({ q: String(height) });
    assert.deepEqual([item.height, item.previous, item.txCount], [height, previous, 1]);
    assert.notEqual(item.hash, orphan);
    assert.deepEqual(transactions.map(tx => tx.coinbase), [true]);
    previous = item.hash;
  }
  return previous;
}

function transaction(index, payment, input, height, blockHash, confirmations) {
  const { txid, address, amountSats, changeAddress, changeSats, feeSats, vsize } = payment;
  const tx = index.view({ q: txid }).item;
  assert.equal(tx.txid, txid);
  assert.equal(tx.coinbase, false);
  assert.deepEqual([tx.height, tx.blockHash, tx.confirmations], [height, blockHash, confirmations]);
  assert.deepEqual(tx.inputs, [input]);
  assert.deepEqual([payment.inputTxid, payment.inputVout], [input.txid, input.vout]);
  assert.deepEqual(tx.outputs, [
    { vout: 0, address, sats: amountSats },
    { vout: 1, address: changeAddress, sats: changeSats },
  ]);
  assert.equal(tx.totalSats + tx.feeSats, input.sats);
  assert.deepEqual([tx.feeSats, feeSats, vsize], [2910, 2910, 1455]);
  if (height !== null) {
    const block = index.view({ q: String(height) });
    assert.equal(block.item.hash, blockHash);
    assert.deepEqual(block.transactions.slice(1), [tx]);
  }
  return tx;
}

function output(index, tx, vout, debit) {
  const { txid, height, blockHash, confirmations } = tx;
  const entry = receipt(index, txid, vout);
  const { address, sats } = tx.outputs[vout];
  assert.equal(entry.type, 'receipt');
  assert.deepEqual(entry.item, { txid, vout, address, sats, height, blockHash, confirmations });
  const history = index.view({ q: address });
  assert.deepEqual(history.transactions, debit ? [debit, tx] : [tx]);

  // A pending debit reserves the entire input without reducing its
  // confirmed balance. Historical received value survives settlement.
  const receivedSats = confirmations ? sats : 0;
  const sentSats = debit?.confirmations ? sats : 0;
  assert.deepEqual(entry.account, {
    address, receivedSats, sentSats, balanceSats: receivedSats - sentSats,
    spendableSats: debit ? 0 : receivedSats, immatureSats: 0,
    pendingSats: debit ? sentSats - sats : sats - receivedSats,
    txCount: debit ? 2 : 1,
  });
  return entry;
}

export function observeSpend(rpc) {
  const seen = new Set();
  const index = new NativeIndex((method, ...params) => {
    if (method === 'getblock') {
      assert.ok(!seen.has(params[0]), 'Block downloaded twice');
      seen.add(params[0]);
    }
    return rpc(method, ...params);
  });
  let step = 0, original, outgoing, creditBlock, orphan, replacement, settledTip;

  return async function observe({ height, tip, pending, connections }, credit, spend) {
    // The observer can restart after reading the final block. Refresh the
    // live chain and pool again while keeping the miner's index intact.
    const recheck = step === checkpoints.length;
    const { spending, reads, ...expected } = recheck ? checkpoints.at(-1) : checkpoints[step++];
    assert.deepEqual({ height, pending }, expected);
    if (recheck) assert.equal(tip, settledTip);
    assert.equal(Boolean(spend), spending);
    if (height === 103 && connections === 1) orphan = tip;
    const peers = height === 103 && orphan ? 1 : 2;
    assert.equal(connections, peers);
    const before = seen.size;
    const { updatedAt, ...info } = await index.refresh();
    const readBlocks = seen.size - before;
    assert.equal(readBlocks, recheck ? 0 : reads);
    assert.deepEqual(info, {
      height, tip, pending, peers, stale: false, txCount: height + 2 + Number(spending),
    });

    original ??= structuredClone(credit);
    assert.deepEqual(credit, original);
    assert.equal(credit.amountSats, 700_000_000);
    if (height >= 102) creditBlock ??= tip;
    if (height >= 104) {
      assert.ok(orphan, 'Expected the first confirmation while one peer was disconnected');
      replacement ??= tip;
      assert.equal(replacementTip(index, creditBlock, orphan), replacement);
      if (height === 105) {
        assert.equal(index.view({ q: tip }).item.previous, replacement);
        settledTip = tip;
      }
    }
    const funding = index.view({ q: credit.inputTxid }).item;
    assert.ok(funding.coinbase && funding.height === 1 && credit.inputVout === 0);
    const input = { txid: funding.txid, ...funding.outputs[0] };
    assert.equal(input.sats, 5_000_000_000);
    const paid = transaction(index, credit, input, creditBlock ? 102 : null, creditBlock ?? null, height - 101);
    output(index, paid, 1);

    let debit, returned, change;
    if (spending) {
      outgoing ??= structuredClone(spend);
      assert.deepEqual(spend, outgoing);
      assert.equal(spend.amountSats, 250_000_000);
      debit = transaction(index, spend, { txid: paid.txid, ...paid.outputs[0] },
        pending ? null : height, pending ? null : tip, 1 - pending);
      returned = output(index, debit, 0);
      change = output(index, debit, 1);
    }
    const received = output(index, paid, 0, debit);
    return {
      ...info, readBlocks, credit: received.item, account: received.account,
      returned: returned?.item ?? null, change: change?.item ?? null, changeAccount: change?.account ?? null,
    };
  };
}
