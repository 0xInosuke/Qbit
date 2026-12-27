// Match the user's saved payment details to the locked wallet and to a
// separate public index. No wallet callback or private fields enter the index.
import { isDeepStrictEqual } from 'node:util';
import { MAX_MONEY } from '../core/bitcoin-rules.mjs';
import { NativeIndex } from '../native/index.mjs';
import { receipt } from '../native/receipt.mjs';

function requireMatch(ok) {
  if (!ok) throw new Error('Payment receipt could not be verified');
}

export function validateReceipt(expected) {
  // The reviewed payment template places the recipient first and optional
  // change second. Keep the explorer's more general lookup separate.
  const { vout, address, sats } = expected;
  requireMatch(Object.is(vout, 0) && typeof address === 'string' &&
    /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address) &&
    Number.isSafeInteger(sats) && sats > 0 && sats <= Number(MAX_MONEY));
  return { vout, address, sats };
}

// An equal pool size does not establish that the same payments were visible.
// Check both pool reads made by the index against the wallet's opening state.
function pinnedReader(read, state) {
  return async (method, ...params) => {
    const reply = await read(method, ...params);
    if (method === 'getnetworkinfo') {
      requireMatch(reply.networkactive === false && reply.connections === 0);
    } else if (method === 'getblockchaininfo') {
      requireMatch(reply.bestblockhash === state.tip && reply.blocks === state.height &&
        reply.initialblockdownload === false);
    } else if (method === 'getrawmempool') {
      requireMatch(reply.mempool_sequence === state.sequence && Array.isArray(reply.txids) &&
        reply.txids.length === state.ids.length && isDeepStrictEqual(reply.txids.toSorted(), state.ids));
    }
    return reply;
  };
}

export async function matchPaymentReceipt(read, state, payment, expected) {
  const { record, status, debit } = payment;
  requireMatch(status === 'pending' || status === 'confirmed');
  const { txid, confirmations, decoded } = record;
  const { vout, address, sats } = expected;
  requireMatch(decoded.vout[vout].scriptPubKey.address === address && debit.amountSats === sats);

  const index = new NativeIndex(pinnedReader(read, state));
  await index.refresh();
  const view = receipt(index, txid, vout);
  requireMatch(view.type === 'receipt' && view.info.stale === false);
  requireMatch(isDeepStrictEqual(view.item, {
    txid, vout, address, sats, confirmations,
    height: record.blockheight ?? null, blockHash: record.blockhash ?? null,
  }));
  return { vout, address, sats, fragment: '#q=' + txid + '&vout=' + vout };
}
