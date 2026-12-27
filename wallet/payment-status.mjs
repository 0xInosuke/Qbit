// A local observation of one outgoing payment. Historical wallet entries
// survive pool eviction, chain reorganizations and competing transactions.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { COIN, MAX_MONEY } from '../core/bitcoin-rules.mjs';
import { matchPaymentReceipt, validateReceipt } from './payment-receipt.mjs';
import { reconcileChange, reconcilePayment } from './payment-reconciliation.mjs';
import { inspectPayment } from './payment-wire.mjs';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const isId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

function check(ok) {
  if (!ok) throw new Error('Inconsistent payment observation');
}

function positiveSats(amount) {
  const sats = Math.round(amount * Number(COIN));
  check(count(sats) && sats > 0 && sats <= Number(MAX_MONEY) && sats / Number(COIN) === amount);
  return sats;
}

function checkedIds(ids, max) {
  check(Array.isArray(ids) && ids.length <= max && ids.every(isId) && new Set(ids).size === ids.length);
  return [...ids].sort();
}

async function anchor(rpc, wallet, name) {
  const network = await rpc('getnetworkinfo');
  check(network?.version === 320100 && network.networkactive === false && network.connections === 0);
  check(isDeepStrictEqual(await rpc('getpeerinfo'), []));
  const chain = await rpc('getblockchaininfo');
  check(chain?.chain === 'regtest' && chain.pruned === false && chain.initialblockdownload === false);
  const { blocks: height, bestblockhash: tip } = chain;
  check(count(height) && isId(tip) && await rpc('getblockhash', 0) === GENESIS);

  const info = await wallet('getwalletinfo');
  check(info?.walletname === name && info.descriptors === true && info.blank === true &&
    info.private_keys_enabled === true && info.scanning === false && info.unlocked_until === 0 &&
    info.lastprocessedblock?.height === height && info.lastprocessedblock.hash === tip);
  const funds = await wallet('getqbitbalance');
  check(funds?.wallet_locked === true && count(funds.reserve));
  check((await rpc('getmempoolinfo'))?.loaded === true);
  const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
  check(count(sequence));
  return { height, tip, sequence, ids: checkedIds(txids, 1000), funds };
}

async function history(wallet, txid, state, allowMissing = false) {
  let record;
  try {
    record = await wallet('gettransaction', txid, true, true);
  } catch (error) {
    if (allowMissing && error?.code === -5 && !state.ids.includes(txid)) return null;
    throw error;
  }
  check(record?.txid === txid && record.decoded?.txid === txid &&
    record.lastprocessedblock?.height === state.height && record.lastprocessedblock.hash === state.tip &&
    Number.isSafeInteger(record.confirmations));
  return record;
}

async function checkOutput(wallet, output, script, change) {
  const address = output.scriptPubKey.address;
  check(typeof address === 'string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address));
  check(change ? output.ischange === true : output.ischange === undefined);
  const info = await wallet('getaddressinfo', address);
  check(info?.address === address && info.scriptPubKey === script && info.ismine === change &&
    info.ischange === change && info.iswatchonly === false && info.iswitness === true &&
    info.witness_version === 2 && info.witness_program === script.slice(4));
}

async function inspectDebit(wallet, record, state) {
  const { inputs, outputs, vsize } = inspectPayment(record, record.txid);
  const [recipient, change] = outputs;
  const { vin, vout } = record.decoded;
  check(Array.isArray(record.details) && record.details.length === 1);
  const [send] = record.details;
  check(send.category === 'send' && send.vout === 0 && send.address === vout[0].scriptPubKey.address &&
    send.amount === record.amount && send.fee === record.fee && typeof send.abandoned === 'boolean');
  check(record.amount === -recipient.sats / Number(COIN) && typeof record.fee === 'number');
  const feeSats = positiveSats(-record.fee);
  await checkOutput(wallet, vout[0], recipient.script, false);
  if (change) await checkOutput(wallet, vout[1], change.script, true);

  // A spent prevout is absent from gettxout. Recover it from wallet history
  // and match its witness program to the public key in this exact payment.
  const coins = [];
  let total = 0;
  for (const [index, input] of inputs.entries()) {
    const parent = await history(wallet, input.txid, state);
    const coin = parent.decoded.vout[input.vout];
    const key = Buffer.from(vin[index].txinwitness[1], 'hex');
    const program = createHash('sha256').update(key).digest('hex');
    check(coin?.n === input.vout && coin.scriptPubKey?.hex === '5220' + program);
    coins.push({
      txid: input.txid, vout: input.vout, depth: parent.confirmations,
      height: parent.blockheight, block: parent.blockhash,
      value: coin.value, script: coin.scriptPubKey.hex,
    });
    total += positiveSats(coin.value);
    check(total <= Number(MAX_MONEY));
  }
  const changeSats = change?.sats ?? 0;
  check(total === recipient.sats + changeSats + feeSats);
  const debit = { amountSats: recipient.sats, changeSats, feeSats, vsize, abandoned: send.abandoned };
  return { debit, coins };
}

async function verifyActive(rpc, record, state) {
  const { txid, confirmations, blockheight, blockhash } = record;
  let active;
  if (confirmations > 0) {
    check(!state.ids.includes(txid) && count(blockheight) && blockheight > 0 &&
      confirmations === state.height - blockheight + 1 && isId(blockhash));
    check(await rpc('getblockhash', blockheight) === blockhash);
    active = await rpc('getrawtransaction', txid, true, blockhash);
    check(active?.in_active_chain === true && active.blockhash === blockhash &&
      active.confirmations === confirmations);
  } else {
    check(confirmations === 0 && state.ids.includes(txid));
    active = await rpc('getrawtransaction', txid, true);
    check(active?.blockhash === undefined &&
      (active.confirmations === undefined || active.confirmations === 0));
  }
  check(active.txid === txid && isId(active.hash) && active.hash === record.wtxid &&
    typeof active.hex === 'string' && active.hex === record.hex);
  return active;
}

// Only report a direct conflict after finding an active spend of the same
// outpoint. Wallet conflicts can also list a losing transaction on a winner.
async function verifyRival(rpc, wallet, record, state, rivals, source, counterpart) {
  for (const id of rivals) {
    if (counterpart && id !== counterpart.txid) continue;
    const other = counterpart ?? await history(wallet, id, state);
    if (source === 'chain' && other.confirmations !== -record.confirmations) continue;
    if (source === 'mempool' && (!state.ids.includes(id) || other.confirmations !== 0)) continue;
    const active = await verifyActive(rpc, other, state);
    check(isDeepStrictEqual(active.vin, other.decoded.vin));
    const shared = active.vin.some(input => record.decoded.vin.some(own =>
      input.txid === own.txid && input.vout === own.vout));
    if (shared) return active;
  }
  throw new Error('No verified conflicting spend');
}

async function classify(rpc, wallet, record, state, abandoned, counterpart) {
  const { txid, confirmations } = record;
  const pool = checkedIds(record.mempoolconflicts, 73);
  const conflicts = checkedIds(record.walletconflicts, 73);
  check(!pool.includes(txid) && !conflicts.includes(txid));
  check(pool.every(id => state.ids.includes(id)) &&
    conflicts.every(id => !state.ids.includes(id) || pool.includes(id)));
  if (confirmations <= 0) check(record.blockheight == null && record.blockhash == null);
  if (confirmations > 0 || state.ids.includes(txid)) {
    check(!abandoned && !pool.length);
    await verifyActive(rpc, record, state);
    return { status: confirmations ? 'confirmed' : 'pending' };
  }
  if (confirmations < 0) {
    const rival = await verifyRival(rpc, wallet, record, state, conflicts, 'chain', counterpart);
    return { status: 'conflicted', conflictSource: 'chain', rival };
  }
  if (pool.length) {
    const rival = await verifyRival(rpc, wallet, record, state, pool, 'mempool', counterpart);
    return { status: 'conflicted', conflictSource: 'mempool', rival };
  }
  return { status: 'inactive' };
}

async function observe(rpc, wallet, state, record, reconcile, counterpart) {
  if (!record) {
    const debit = { amountSats: null, changeSats: null, feeSats: null, vsize: null, abandoned: null };
    return { status: 'unknown', debit, reconciliation: null };
  }
  const { debit, coins } = await inspectDebit(wallet, record, state);
  const result = await classify(rpc, wallet, record, state, debit.abandoned, counterpart);
  const reconciliation = reconcile
    ? await reconcilePayment(rpc, state, record, result, coins, debit)
    : null;
  return { ...result, record, debit, coins, reconciliation };
}

// Both records must explain the same conflict. Never total two independent
// snapshots, since a reorganization could move the debit between them.
function comparePayments(first, other) {
  const [active, lost] = first.status === 'conflicted' ? [other, first] : [first, other];
  check(active.status === 'confirmed' || active.status === 'pending');
  check(lost.status === 'conflicted' && lost.rival.txid === active.record.txid);
  check(active.record.walletconflicts.includes(lost.record.txid));
  check(lost.record.walletconflicts.includes(active.record.txid));
  check(lost.conflictSource === (active.status === 'confirmed' ? 'chain' : 'mempool'));
  check(lost.record.confirmations === -active.record.confirmations);

  let sharedInputs = 0;
  for (const coin of lost.coins) {
    const match = active.coins.find(row => row.txid === coin.txid && row.vout === coin.vout);
    if (!match) continue;
    check(isDeepStrictEqual(match, coin));
    sharedInputs++;
  }
  check(sharedInputs > 0);
  const { confirmedDebitSats, pendingDebitSats } = active.reconciliation;
  return {
    otherTxid: other.record.txid, otherStatus: other.status,
    activeTxid: active.record.txid, sharedInputs, confirmedDebitSats, pendingDebitSats,
  };
}

// An absent UTXO alone cannot identify its spender. Verify the named child's
// signed inputs and funding history against this exact change output.
async function verifyChangeSpend(rpc, wallet, state, parent, changeOutput, txid) {
  check(parent.status === 'confirmed' && parent.debit.changeSats > 0);
  const pending = changeOutput.status === 'spent-in-pool';
  check(pending || changeOutput.status === 'spent-on-chain');
  const record = await history(wallet, txid, state);
  const child = await observe(rpc, wallet, state, record, true);
  check(child.status === (pending ? 'pending' : 'confirmed'));

  const source = parent.record;
  const output = source.decoded.vout[1];
  const fromParent = child.coins.filter(coin => coin.txid === source.txid);
  check(isDeepStrictEqual(fromParent, [{
    txid: source.txid, vout: 1, height: source.blockheight, block: source.blockhash,
    depth: source.confirmations, value: output.value, script: output.scriptPubKey.hex,
  }]));
  if (!pending) check(record.blockheight > source.blockheight && record.blockhash !== source.blockhash);
  check(isDeepStrictEqual(record, await history(wallet, txid, state)));

  const { amountSats, feeSats, changeSats } = child.debit;
  return {
    txid, status: child.status, confirmations: record.confirmations, blockHash: record.blockhash ?? null,
    amountSats, feeSats, changeSats, inputCount: child.reconciliation.inputCount,
  };
}

// Block-scoped reads can still find the original signed bytes after rollback.
// Core reports depth -1 for a detached block and 0 for a transaction in it.
async function priorInclusion(rpc, state, record, hash) {
  const block = await rpc('getblock', hash, 1);
  check(block?.hash === hash && count(block.height) && block.height > 0 && block.height <= 0x7fffffff);
  const { height, tx } = block;
  check(Array.isArray(tx) && block.nTx === tx.length && tx.every(isId) &&
    new Set(tx).size === tx.length && tx.indexOf(record.txid) > 0);

  // A rollback can leave the saved height above the new tip.
  let canonical = null;
  if (height <= state.height) {
    canonical = await rpc('getblockhash', height);
    check(isId(canonical) && (canonical === state.tip) === (height === state.height));
  }
  const active = canonical === hash;
  const depth = active ? state.height - height + 1 : 0;
  check((hash === state.tip) === (active && height === state.height));
  check(block.confirmations === (active ? depth : -1));
  check(active === (record.blockhash === hash));
  if (record.confirmations > 0) {
    check((record.blockheight === height) === (record.blockhash === canonical));
    if (active) check(record.confirmations === depth);
  }

  const payment = await rpc('getrawtransaction', record.txid, true, hash);
  check(payment?.blockhash === hash && payment.in_active_chain === active && payment.confirmations === depth);
  check(payment.txid === record.txid && payment.hash === record.wtxid && payment.hex === record.hex);
  return { block, canonical, payment, active };
}

export async function readPaymentStatus(rpc, wallet, options, reader) {
  try {
    const { name, txid, compare, previousBlock: previousHash, spentBy, change = spentBy !== undefined } = options;
    const expected = options.receipt === undefined ? null : validateReceipt(options.receipt);
    const extended = compare !== undefined || previousHash !== undefined || change || expected !== null;
    const { reconcile = extended } = options;
    check(isId(txid) && typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name));
    check(typeof reconcile === 'boolean');
    if (expected) check(reconcile && !change && compare === undefined && typeof reader === 'function');
    check(typeof change === 'boolean' && (!change || (reconcile && compare === undefined)));
    check(spentBy === undefined || (change && isId(spentBy) && spentBy !== txid));
    check(compare === undefined || (reconcile && isId(compare) && compare !== txid));
    check(previousHash === undefined || (reconcile && isId(previousHash) && compare === undefined));
    const state = await anchor(rpc, wallet, name);
    const help = await rpc('help', 'reviewqbit');
    check(typeof help === 'string' && /^reviewqbit\s/.test(help));

    const record = await history(wallet, txid, state, !extended);
    const prior = previousHash ? await priorInclusion(rpc, state, record, previousHash) : null;
    const counterpart = compare ? await history(wallet, compare, state) : null;
    const first = await observe(rpc, wallet, state, record, reconcile, counterpart);
    const receipt = expected ? await matchPaymentReceipt(reader, state, first, expected) : null;
    const changeOutput = change ? await reconcileChange(rpc, state, first, spentBy) : null;
    const changeSpend = spentBy ? await verifyChangeSpend(rpc, wallet, state, first, changeOutput, spentBy) : null;
    let comparison;
    if (counterpart) {
      const other = await observe(rpc, wallet, state, counterpart, true, record);
      comparison = comparePayments(first, other);
      check(isDeepStrictEqual(counterpart, await history(wallet, compare, state)));
    }
    let previousBlock;
    if (prior) {
      check(isDeepStrictEqual(prior, await priorInclusion(rpc, state, record, previousHash)));
      const { active, block: { hash, height } } = prior;
      const outcome = active ? 'unchanged' : first.status === 'confirmed' ? 'reconfirmed' : 'disconnected';
      previousBlock = { hash, height, active, outcome };
    }
    check(isDeepStrictEqual(record, await history(wallet, txid, state, !extended)));
    check(isDeepStrictEqual(state, await anchor(rpc, wallet, name)));
    return {
      txid, status: first.status, conflictSource: first.conflictSource ?? null,
      height: state.height, tip: state.tip, confirmations: record?.confirmations ?? 0,
      blockHeight: record?.blockheight ?? null, blockHash: record?.blockhash ?? null,
      ...first.debit, ...(reconcile && { reconciliation: first.reconciliation }),
      ...(receipt && { receipt }),
      ...(changeOutput && { changeOutput }), ...(changeSpend && { changeSpend }),
      ...(comparison && { comparison }), ...(previousBlock && { previousBlock }), walletLocked: true, retry: false,
      warning: 'Local observation only. Do not repeat a payment based on this check.',
    };
  } catch {
    throw new Error('Cannot verify the payment. Do not repeat it based on this check.');
  }
}
