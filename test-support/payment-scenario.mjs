// Local RPC fixtures shared by single-payment and competing-payment tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readPaymentStatus } from '../wallet/payment-status.mjs';
import { encode, fixture } from './payment-fixture.mjs';

export const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
export const tip = 'ab'.repeat(32);
export const name = 'alice';
const recipient = 'qbcrt1z' + 'p'.repeat(58);
export const change = 'qbcrt1z' + 'q'.repeat(58);

export function scenario() {
  const tx = fixture();
  const [payment, refund] = tx.vout;
  payment.scriptPubKey.address = recipient;
  refund.scriptPubKey.address = change;
  refund.ischange = true;
  const fee = -2910 / 1e8;
  const send = { category: 'send', amount: -2.5, fee, vout: 0, abandoned: false, address: recipient };
  const block = { height: 102, hash: tip };
  const row = {
    ...encode(tx), amount: -2.5, fee, confirmations: 0, details: [send], lastprocessedblock: block,
    walletconflicts: [], mempoolconflicts: [],
  };
  const { txid } = row;
  const [input] = tx.vin;
  const key = Buffer.from(input.txinwitness[1], 'hex');
  const program = createHash('sha256').update(key).digest('hex');
  const coin = { n: 2, value: 7, scriptPubKey: { hex: '5220' + program } };
  const parent = {
    txid: input.txid, lastprocessedblock: block, confirmations: 101,
    decoded: { txid: input.txid, vout: [null, null, coin] },
  };
  const pool = { txids: [txid], mempool_sequence: 7 };
  const active = { txid, hash: row.wtxid, hex: row.hex };
  const info = {
    walletname: name, descriptors: true, blank: true, private_keys_enabled: true, scanning: false,
    unlocked_until: 0, lastprocessedblock: block,
  };
  const calls = [];
  const handlers = {
    getnetworkinfo: () => ({ networkactive: false, version: 320100, connections: 0 }),
    getpeerinfo: () => [],
    getblockchaininfo: () => ({
      chain: 'regtest', pruned: false, initialblockdownload: false, blocks: 102, bestblockhash: tip,
    }),
    getblockhash: height => height ? tip : genesis,
    getmempoolinfo: () => ({ loaded: true }),
    getrawmempool: () => pool,
    getrawtransaction: () => active,
    help: method => method + ' address amount fee_rate',
    getwalletinfo: () => info,
    getqbitbalance: () => ({ wallet_locked: true, reserve: 14 }),
    gettransaction: id => id === txid ? row : parent,
    getaddressinfo: address => {
      const mine = address === change;
      const scriptPubKey = tx.vout[Number(mine)].scriptPubKey.hex;
      return {
        address, scriptPubKey, ischange: mine, ismine: mine, iswatchonly: false, iswitness: true,
        witness_version: 2, witness_program: scriptPubKey.slice(4),
      };
    },
  };
  async function call(method, ...params) {
    calls.push(method);
    return structuredClone(handlers[method](...params));
  }
  return {
    row, send, active, parent, coin, pool, info, handlers, calls, call,
    read: (reconcile = false) => readPaymentStatus(call, call, { name, txid, reconcile }),
  };
}

export function funded() {
  const lab = scenario();
  const { handlers, parent, coin, row, active } = lab;
  const blockhash = 'de'.repeat(32);
  Object.assign(parent, { blockheight: 2, blockhash });
  const funding = {
    ...structuredClone(parent.decoded), blockhash, confirmations: 101, in_active_chain: true,
  };
  const unspent = { ...structuredClone(coin), bestblock: tip, confirmations: 101 };
  const point = { txid: parent.txid, vout: coin.n };
  handlers.getblockhash = height => height === 2 ? blockhash : height ? tip : genesis;
  handlers.getrawtransaction = (id, verbose, hash) => {
    if (id !== parent.txid) return active;
    assert.equal(verbose, true);
    assert.equal(hash, blockhash);
    return funding;
  };
  handlers.gettxout = (id, n, includePool) => {
    assert.deepEqual({ txid: id, vout: n }, point);
    return includePool ? null : unspent;
  };
  handlers.gettxspendingprevout = outputs => {
    assert.deepEqual(outputs, [point]);
    return [{ ...point, spendingtxid: row.txid }];
  };
  return { ...lab, funding, unspent, point };
}
