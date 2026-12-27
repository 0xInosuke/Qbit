// Classify each confirmed funding output relative to the already verified
// payment (or its direct rival). An unexplained spend invalidates the read.
import { isDeepStrictEqual } from 'node:util';

function check(ok) {
  if (!ok) throw new Error('Inconsistent payment inputs');
}

function expectedSpend(result, input, txid) {
  if (result.status === 'confirmed') return { mined: true };
  if (result.status === 'pending') return { mined: false, spender: txid };
  const shared = result.rival?.vin.some(v => v.txid === input.txid && v.vout === input.vout);
  if (!shared) return { mined: false };
  if (result.conflictSource === 'chain') return { mined: true };
  return { mined: false, spender: result.rival.txid };
}

// Once an input is mined, neither UTXO view can attest to its original
// amount. Read the funding block explicitly, without requiring a tx index.
async function verifyFunding(rpc, state, coin, spendDepth) {
  const { height, block, depth, txid, vout } = coin;
  check(depth > 0 && depth >= spendDepth && height > 0 && height === state.height - depth + 1);
  check(!state.ids.includes(txid) && typeof block === 'string' && /^[a-f0-9]{64}$/.test(block));
  check(await rpc('getblockhash', height) === block);
  const parent = await rpc('getrawtransaction', txid, true, block);
  check(parent?.txid === txid && parent.in_active_chain === true &&
    parent.blockhash === block && parent.confirmations === depth);
  const output = parent.vout[vout];
  check(output?.n === vout && output.value === coin.value && output.scriptPubKey?.hex === coin.script);
}

function checkView(output, coin, tip, spent) {
  if (spent) return check(output === null);
  check(output?.bestblock === tip && output.confirmations === coin.depth &&
    output.value === coin.value && output.scriptPubKey?.hex === coin.script);
}

// The payment describes the original change. A child can already have
// spent it, even while the payment itself is still in the local pool.
export async function reconcileChange(rpc, state, { record, status, debit }, expectedChild) {
  const sats = debit.changeSats;
  if (sats === 0) return { status: 'none', unspentOnChainSats: 0, unspentWithPoolSats: 0 };

  const { txid, confirmations, decoded } = record;
  const point = { txid, vout: 1 };
  const chain = await rpc('gettxout', txid, 1, false);
  const pool = await rpc('gettxout', txid, 1, true);
  const spends = await rpc('gettxspendingprevout', [point]);
  const child = spends?.[0]?.spendingtxid;
  const spentInPool = child !== undefined;
  if (spentInPool) check(child !== txid && state.ids.includes(child));
  if (spentInPool && expectedChild !== undefined) check(child === expectedChild);
  check(isDeepStrictEqual(spends, [spentInPool ? { ...point, spendingtxid: child } : point]));

  const confirmed = status === 'confirmed';
  const active = confirmed || status === 'pending';
  const spentOnChain = confirmed && chain === null;
  if (spentInPool) check(active && !spentOnChain);
  const change = decoded.vout[1];
  const coin = { depth: confirmations, value: change.value, script: change.scriptPubKey.hex };
  checkView(chain, coin, state.tip, !confirmed || spentOnChain);
  checkView(pool, coin, state.tip, !active || spentOnChain || spentInPool);
  for (const output of [chain, pool]) {
    if (output !== null) check(output.coinbase === false);
  }

  let outcome = active ? status : 'inactive';
  if (spentOnChain) outcome = 'spent-on-chain';
  if (spentInPool) outcome = 'spent-in-pool';
  return { status: outcome, unspentOnChainSats: chain ? sats : 0, unspentWithPoolSats: pool ? sats : 0 };
}

export async function reconcilePayment(rpc, state, record, result, coins, debit) {
  const outputs = coins.map(({ txid, vout }) => ({ txid, vout }));
  const spends = await rpc('gettxspendingprevout', outputs);
  check(Array.isArray(spends) && spends.length === coins.length);
  let unspentOnChain = 0;
  let unspentWithPool = 0;
  for (const [index, coin] of coins.entries()) {
    const { txid, vout } = coin;
    const { mined, spender } = expectedSpend(result, coin, record.txid);
    await verifyFunding(rpc, state, coin, mined ? Math.abs(record.confirmations) : 0);
    const expected = spender ? { txid, vout, spendingtxid: spender } : { txid, vout };
    check(isDeepStrictEqual(spends[index], expected));
    const chain = await rpc('gettxout', txid, vout, false);
    const pool = await rpc('gettxout', txid, vout, true);
    checkView(chain, coin, state.tip, mined);
    checkView(pool, coin, state.tip, mined || Boolean(spender));
    if (chain) unspentOnChain++;
    if (pool) unspentWithPool++;
  }

  // Exclude change and count this payment once, regardless of input count.
  const cost = debit.amountSats + debit.feeSats;
  return {
    inputCount: coins.length, unspentOnChain, unspentWithPool,
    confirmedDebitSats: result.status === 'confirmed' ? cost : 0,
    pendingDebitSats: result.status === 'pending' ? cost : 0,
  };
}
