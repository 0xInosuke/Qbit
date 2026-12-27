// Keep the explorer alive while its local daemon restarts. The controller
// supplies no blocks or transactions. Only the read-only index queries Core.
import assert from 'node:assert/strict';
import { NativeIndex } from '../native/index.mjs';
import { receipt } from '../native/receipt.mjs';

const checkpoints = new Set([
  'pending', 'audit 102', 'resume', 'resume-pending', 'resume-twice', 'cold-start',
  'restore-pool', 'still-pending', 'rejoin', 'catch-up', 'audit 104',
]);

function account(index, output, tx, confirmed) {
  const { item, account, info } = receipt(index, tx.txid, output.vout);
  assert.deepEqual(item, {
    ...output, txid: tx.txid, height: tx.height, blockHash: tx.blockHash, confirmations: tx.confirmations,
  });
  const history = index.view({ q: output.address });
  assert.deepEqual(history.info, info);
  assert.deepEqual(history.transactions, [tx]);
  assert.deepEqual(account, {
    address: output.address, txCount: 1, sentSats: 0, immatureSats: 0,
    balanceSats: confirmed ? output.sats : 0, spendableSats: confirmed ? output.sats : 0,
    pendingSats: confirmed ? 0 : output.sats, receivedSats: confirmed ? output.sats : 0,
  });
  return account;
}

export function observePayer(rpc) {
  let readBlocks = 0;
  const index = new NativeIndex((method, ...params) => {
    if (method === 'getblock') readBlocks++;
    return rpc(method, ...params);
  });
  let original, replacement, changeAddress;

  return async function observe(event, state, payment) {
    if (!checkpoints.has(event)) return;
    readBlocks = 0;
    const { updatedAt, ...info } = await index.refresh();
    const { height, tip, connections, pending } = state;
    const absent = event === 'cold-start';
    const confirmed = !absent && pending === 0;
    assert.deepEqual(info, {
      height, tip, peers: connections, pending, stale: false, txCount: height + 1 + Number(!absent),
    });
    const top = index.view({ q: String(height) });
    assert.deepEqual(top, index.view({ q: tip }));
    assert.equal(top.item.hash, tip);
    assert.deepEqual(top.transactions.slice(1).map(t => t.txid), confirmed ? [payment.txid] : []);
    if (height === 102) original = tip;
    if (height > 102) {
      const active = index.view({ q: '102' });
      replacement ??= active.item.hash;
      assert.equal(active.item.hash, replacement);
      assert.notEqual(replacement, original);
      assert.equal(active.item.txCount, 1);
      assert.equal(index.view({ q: original }).type, 'missing');
    }

    const summary = { ...info, readBlocks, replacement, blockTransactions: top.item.txCount };
    const result = index.view({ q: payment.txid });
    if (absent) {
      for (const query of [result, index.view({ q: payment.address }), index.view({ q: changeAddress }),
        receipt(index, payment.txid, 0), receipt(index, payment.txid, 1)]) {
        assert.equal(query.type, 'missing');
      }
      return { ...summary, txid: null, recipient: null, change: null };
    }

    const tx = result.item;
    assert.equal(tx.txid, payment.txid);
    assert.equal(tx.feeSats, 2910);
    assert.equal(tx.inputs.length, 1);
    assert.equal(tx.inputs[0].txid, state.input);
    assert.equal(tx.outputs.length, 2);
    assert.equal(tx.outputs[0].address, payment.address);
    assert.equal(tx.outputs[0].sats, 700_000_000);
    changeAddress ??= tx.outputs[1].address;
    assert.equal(tx.outputs[1].address, changeAddress);
    assert.notEqual(changeAddress, payment.address);
    assert.equal(tx.outputs[1].sats, 4_299_997_090);
    assert.deepEqual([tx.blockHash, tx.height, tx.confirmations],
      confirmed ? [tip, height, 1] : [null, null, 0]);
    const [recipient, change] = tx.outputs.map(output => account(index, output, tx, confirmed));
    assert.equal(change.spendableSats, state.balance.spendableSats);
    assert.equal(change.pendingSats, state.balance.pendingSats);
    return { ...summary, txid: tx.txid, blockHash: tx.blockHash, confirmations: tx.confirmations,
      feeSats: tx.feeSats, recipient, change };
  };
}
