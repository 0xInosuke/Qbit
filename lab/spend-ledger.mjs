// Each peer reconstructs the two transactions from its own pool and blocks.
// Neither a transaction ID nor serialized bytes arrive on the control pipe.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sats = value => Math.round(value * 1e8);
const digest = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

async function payment(rpc, block, inputTxid, inputSats, amountSats) {
  const ids = !block ? await rpc('getrawmempool') : (await rpc('getblock', block, 1)).tx.slice(1);
  assert.equal(ids.length, 1);
  const [txid] = ids;
  const tx = await rpc('getrawtransaction', txid, true, ...(block ? [block] : []));
  assert.equal(tx.txid, txid);
  assert.deepEqual([tx.vin.length, tx.vout.length, tx.vsize], [1, 2, 1455]);
  const [input] = tx.vin;
  assert.deepEqual([input.txid, input.vout], [inputTxid, 0]);
  assert.deepEqual(input.txinwitness.map(item => item.length / 2), [3309, 1952]);
  const [paid, change] = tx.vout;
  assert.deepEqual([paid.n, change.n, sats(paid.value)], [0, 1, amountSats]);
  const changeSats = sats(change.value);
  const feeSats = inputSats - amountSats - changeSats;
  assert.equal(feeSats, 2 * tx.vsize);
  return {
    txid, signedDigest: digest(tx.hex), inputTxid, inputVout: input.vout,
    address: paid.scriptPubKey.address, amountSats, changeAddress: change.scriptPubKey.address,
    changeSats, feeSats, vsize: tx.vsize,
  };
}

async function checkOutput(rpc, tx, vout, confirmations) {
  const coin = await rpc('gettxout', tx.txid, vout, true);
  assert.equal(coin.confirmations, confirmations);
  assert.equal(coin.scriptPubKey.address, vout ? tx.changeAddress : tx.address);
  assert.equal(sats(coin.value), vout ? tx.changeSats : tx.amountSats);
}

export async function ledger(rpc, state) {
  const { height, pending, tip } = state;
  const funding = await rpc('getblock', await rpc('getblockhash', 1), 1);
  const creditBlock = height >= 102 ? await rpc('getblockhash', 102) : null;
  const credit = await payment(rpc, creditBlock, funding.tx[0], 5_000_000_000, 700_000_000);
  // A reorganization can put the return payment back in the pool above 103.
  // A confirmed return always belongs to the current tip in this exercise.
  const spend = height + pending >= 103
    ? await payment(rpc, pending ? null : tip, credit.txid, credit.amountSats, 250_000_000) : null;
  const onChain = (await rpc('gettxout', credit.txid, 0, false)) !== null;
  const available = (await rpc('gettxout', credit.txid, 0, true)) !== null;
  assert.deepEqual([onChain, available], [height >= 102 && (!spend || pending === 1), !spend]);
  await checkOutput(rpc, credit, 1, height - 101);
  if (spend) {
    for (const vout of [0, 1]) {
      await checkOutput(rpc, spend, vout, 1 - pending);
      const confirmed = await rpc('gettxout', spend.txid, vout, false);
      assert.equal(confirmed !== null, pending === 0);
    }
  } else {
    await checkOutput(rpc, credit, 0, height - 101);
  }
  assert.equal(await rpc('verifychain', 4, 0), true);
  const coins = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.equal(coins.bestblock, tip);
  const peers = await rpc('getpeerinfo');
  const bytes = field => peers.reduce((sum, p) => sum + (p[field].tx ?? 0), 0);
  return {
    credit, spend, verified: true, onChain, available, utxoHash: coins.hash_serialized_3,
    txReceivedBytes: bytes('bytesrecv_per_msg'), txSentBytes: bytes('bytessent_per_msg'),
  };
}

export async function checkWallet(rpc, wallet, { credit, spend }, payer, { height, pending, tip }) {
  for (const tx of [credit, spend].filter(Boolean)) {
    const record = await wallet('gettransaction', tx.txid);
    assert.equal(digest(record.hex), tx.signedDigest);
    assert.deepEqual(record.walletconflicts, []);
    const confirmations = tx === credit ? height - 101 : 1 - pending;
    assert.equal(record.confirmations, confirmations);
    if (confirmations === 0) assert.equal(record.blockhash, undefined);
    else assert.equal(record.blockhash, tx === credit ? await rpc('getblockhash', 102) : tip);
  }
  const sent = payer ? credit : spend;
  if (sent) {
    const change = await wallet('getaddressinfo', sent.changeAddress);
    assert.ok(change.ismine && change.ischange);
    assert.equal((await wallet('getaddressinfo', sent.address)).ismine, false);
  }
  if (!payer && pending === 0) {
    const coins = await wallet('listunspent');
    assert.deepEqual(coins.map(c => [c.txid, c.vout, sats(c.amount)]),
      [spend ? [spend.txid, 1, spend.changeSats] : [credit.txid, 0, credit.amountSats]]);
  }
}

// The isolated peer never saw the first confirmation. Only nodes that
// accepted that block can check its transition to an inactive branch.
export async function branchProof(rpc, state, firstConfirmation) {
  const { height, tip } = state;
  const creditBlock = await rpc('getblockhash', 102);
  const block103 = await rpc('getblockhash', 103);
  const block104 = height >= 104 ? await rpc('getblockhash', 104) : null;
  const orphan = block104 ? firstConfirmation : null;
  const active = await rpc('getblock', block103, 1);
  assert.equal(active.previousblockhash, creditBlock);
  if (block104) {
    const next = await rpc('getblock', block104, 1);
    assert.deepEqual([active.tx.length, next.tx.length, next.previousblockhash], [1, 1, block103]);
    if (height === 104) assert.equal(block104, tip);
    else assert.equal((await rpc('getblockheader', tip)).previousblockhash, block104);
  } else {
    assert.equal(block103, tip);
  }
  if (orphan) {
    const old = await rpc('getblockheader', orphan);
    assert.notEqual(block103, orphan);
    assert.deepEqual([old.confirmations, old.height, old.previousblockhash], [-1, 103, creditBlock]);
  }
  return { creditBlock, block103, block104, orphan };
}
