// A receipt identifies one payment output. The address totals can include
// other payments, subsequent spends and pending changes to the same address.
export function receipt(index, txid, vout) {
  const payment = index.view({ q: txid });
  const { info, item: tx } = payment;
  const missing = { type: 'missing', info };
  if (payment.type !== 'transaction' || tx.coinbase) return missing;

  const output = tx.outputs[vout];
  if (!output?.address || output.vout !== vout) return missing;

  // Both lookups are synchronous. An async refresh cannot publish a new
  // snapshot between the payment lookup and the address lookup.
  const account = index.view({ q: output.address });
  if (account.type !== 'address') throw new Error('Missing indexed payment address');
  const { blockHash, height, confirmations } = tx;
  return {
    type: 'receipt',
    info,
    item: { txid: tx.txid, vout, address: output.address, sats: output.sats, blockHash, height, confirmations },
    account: account.item,
  };
}
