// Independent of the signing CLI. This command never reads a passphrase.
import { parseArgs } from 'node:util';
import { createReader } from '../native/rpc.mjs';
import { openPaymentNode, openPaymentWallet, openReadTransport } from '../shared/rpc-transport.mjs';
import { validateReceipt } from '../wallet/payment-receipt.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';
import { validateRoot } from '../wallet/reservations.mjs';

const usage = 'node core/payment-status.mjs --datadir DIR [--rpcport PORT] [--reconcile] ' +
  '[--compare OTHER_TXID | [--previous-block HASH] ' +
  '[--receipt 0 --recipient ADDRESS --amount-sats SATS | [--change] [--spent-by CHILD_TXID]]] NAME TXID';
const warning = 'Do not repeat a payment based on this check.';

function receiptOptions({ receipt, recipient, 'amount-sats': amount }) {
  if (receipt === undefined && recipient === undefined && amount === undefined) return;
  if (receipt !== '0' || !recipient || !/^[1-9]\d{0,15}$/.test(amount)) throw new Error(usage);
  const output = { vout: 0, address: recipient, sats: Number(amount) };
  validateReceipt(output);
  return output;
}

export function options(args) {
  const { values, tokens, positionals } = parseArgs({
    args, tokens: true, allowPositionals: true,
    options: {
      datadir: { type: 'string' }, rpcport: { type: 'string' },
      reconcile: { type: 'boolean' }, compare: { type: 'string' },
      'previous-block': { type: 'string' }, change: { type: 'boolean' }, 'spent-by': { type: 'string' },
      receipt: { type: 'string' }, recipient: { type: 'string' }, 'amount-sats': { type: 'string' },
    },
  });
  const { datadir, rpcport = '18443', compare, 'previous-block': previousBlock, 'spent-by': spentBy } = values;
  const [name, txid] = positionals;
  if (tokens.length !== Object.keys(values).length + 2 || positionals.length !== 2 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || !/^[a-f0-9]{64}$/.test(txid) ||
      !/^[1-9]\d{0,4}$/.test(rpcport) || Number(rpcport) > 65535) throw new Error(usage);
  const change = values.change || spentBy !== undefined;
  const receipt = receiptOptions(values);
  if (receipt && (change || compare !== undefined)) throw new Error(usage);
  if (compare !== undefined && change) throw new Error(usage);
  for (const id of [compare, spentBy]) {
    if (id !== undefined && (!/^[a-f0-9]{64}$/.test(id) || id === txid)) throw new Error(usage);
  }
  if (previousBlock !== undefined && (compare || !/^[a-f0-9]{64}$/.test(previousBlock))) throw new Error(usage);
  validateRoot(datadir);
  const payment = { datadir, port: Number(rpcport), name, txid };
  if (values.reconcile || change || compare || previousBlock || receipt) payment.reconcile = true;
  if (receipt) payment.receipt = receipt;
  if (change) payment.change = true;
  if (spentBy) payment.spentBy = spentBy;
  if (compare) payment.compare = compare;
  if (previousBlock) payment.previousBlock = previousBlock;
  return payment;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage + '\nUse the txid shown by review. The review_id is a separate approval value.\n' +
      'Use --reconcile to check each input against the chain and local mempool.\n' +
      'Use --receipt 0 --recipient ADDRESS --amount-sats SATS to match the reviewed recipient output ' +
      'against the local explorer index. Enter whole satoshis and keep the output private.\n' +
      'Use --change to check the change output in both views, optionally with --previous-block.\n' +
      'Use --spent-by CHILD_TXID to verify which later payment spent the confirmed change.\n' +
      'Use --compare OTHER_TXID to reconcile two direct competitors in one observation.\n' +
      'Use --previous-block HASH to check an earlier confirmation of this payment.\n' + warning);
  } else {
    try {
      const { datadir, port, ...payment } = options(args);
      const rpc = payment.reconcile ? openPaymentNode(datadir, port) : openReadTransport(datadir, port);
      const wallet = openPaymentWallet(datadir, port, payment.name);
      const reader = payment.receipt ? createReader({ datadir, port }) : undefined;
      const status = await readPaymentStatus(rpc, wallet, payment, reader);
      console.log(JSON.stringify(status, null, 2));
    } catch {
      console.error('Cannot verify payment. Check the transaction ID, locked wallet and disconnected qbitd-review.');
      console.error(warning + '\nUsage: ' + usage);
      process.exitCode = 1;
    }
  }
}
