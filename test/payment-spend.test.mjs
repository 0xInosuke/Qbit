import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { options } from '../core/payment-status.mjs';
import { encode, fixture } from '../test-support/payment-fixture.mjs';
import { funded, name, tip } from '../test-support/payment-scenario.mjs';
import { readPaymentStatus } from '../wallet/payment-status.mjs';

const parentBlock = 'bc'.repeat(32);
const otherId = 'cd'.repeat(32);
const refused = error => error.message === 'Cannot verify the payment. Do not repeat it based on this check.' &&
  !error.cause;

test('spent-by requires a distinct child ID and enables both change and input checks', t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-spend-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = ['--datadir', root, name, tip];
  const expected = { datadir: root, port: 18443, name, txid: tip, spentBy: otherId, change: true, reconcile: true };
  assert.deepEqual(options([...args, '--spent-by', otherId]), expected);
  assert.deepEqual(options(['--change', '--reconcile', '--spent-by=' + otherId,
    '--previous-block', parentBlock, ...args]), { ...expected, previousBlock: parentBlock });
  for (const flags of [
    ['--spent-by'], ['--spent-by='], ['--spent-by', tip], ['--spent-by', otherId.toUpperCase()],
    ['--spent-by', otherId.slice(1)], ['--spent-by', otherId, '--spent-by', otherId],
    ['--spent-by', otherId, '--compare', parentBlock],
  ]) assert.throws(() => options([...args, ...flags]));
});

function activeTransaction(row) {
  const { decoded, hex, confirmations, blockhash } = row;
  return { ...structuredClone(decoded), hex, confirmations,
    ...(confirmations && { blockhash, in_active_chain: true }) };
}

// The first payment is mined at 101. Its change can fund the second payment
// alone or as the last of two inputs. The local tip is always at 102.
function payments({ mined = false, extra = false, unrelated = false } = {}) {
  const lab = funded();
  const { row, handlers, pool, call, parent: fundingRow, funding } = lab;
  const feeSats = extra ? 5626 : 2910;
  const childTx = fixture(extra ? 2 : 1, [100_000_000, 349_997_090 + (extra ? 100_000_000 : 0) - feeSats]);
  const input = childTx.vin.at(-1);
  input.txinwitness[1] = '08'.repeat(1952);
  const program = createHash('sha256').update(Buffer.from(input.txinwitness[1], 'hex')).digest('hex');
  const change = row.decoded.vout[1];
  change.scriptPubKey.hex = '5220' + program;
  Object.assign(row, encode(row.decoded), { blockheight: 101, blockhash: parentBlock, confirmations: 2 });
  input.txid = unrelated ? otherId : row.txid;
  input.vout = 1;
  const recipient = row.details[0].address;
  childTx.vout[0].scriptPubKey.address = recipient;
  childTx.vout[1].scriptPubKey.address = 'qbcrt1z' + 'r'.repeat(58);
  childTx.vout[1].ischange = true;
  if (extra) childTx.vin[0].txid = otherId;
  const fee = -feeSats / 1e8;
  const child = {
    ...encode(childTx), amount: -1, fee, lastprocessedblock: row.lastprocessedblock,
    walletconflicts: [], mempoolconflicts: [], confirmations: Number(mined),
    ...(mined && { blockheight: 102, blockhash: tip }),
    details: [{ category: 'send', address: recipient, vout: 0, amount: -1, fee, abandoned: false }],
  };
  const parentRaw = activeTransaction(row);
  const childRaw = activeTransaction(child);
  const records = new Map([[row.txid, row], [child.txid, child], [fundingRow.txid, fundingRow]]);
  const raw = new Map([[row.txid, parentRaw], [child.txid, childRaw], [fundingRow.txid, funding]]);
  if (extra || unrelated) {
    const other = structuredClone(fundingRow);
    other.txid = other.decoded.txid = otherId;
    if (extra) other.decoded.vout[2].value = 1;
    else other.decoded.vout[1] = structuredClone(change);
    records.set(otherId, other);
    raw.set(otherId, activeTransaction(other));
  }

  pool.txids = mined ? [] : [child.txid];
  const original = { ...handlers };
  handlers.gettransaction = id => records.get(id);
  handlers.getrawtransaction = (id, verbose, hash) => {
    assert.equal(verbose, true);
    assert.equal(hash, raw.get(id).blockhash);
    return raw.get(id);
  };
  handlers.getblockhash = height => height === 101 ? parentBlock : original.getblockhash(height);
  handlers.getblock = hash => ({
    hash, height: 101, nTx: 2, tx: ['00'.repeat(32), row.txid], confirmations: 2,
  });
  handlers.getaddressinfo = address => {
    if (address !== childTx.vout[1].scriptPubKey.address) return original.getaddressinfo(address);
    const scriptPubKey = childTx.vout[1].scriptPubKey.hex;
    return { ...original.getaddressinfo(change.scriptPubKey.address), address, scriptPubKey,
      witness_program: scriptPubKey.slice(4) };
  };
  handlers.gettxout = (id, n, withPool) => {
    if (mined || withPool || id === fundingRow.txid) return null;
    const record = records.get(id);
    return { ...record.decoded.vout[n], bestblock: tip, confirmations: record.confirmations, coinbase: false };
  };
  handlers.gettxspendingprevout = points => points.map(point =>
    mined || point.txid === fundingRow.txid ? point : { ...point, spendingtxid: child.txid });
  const check = overrides => readPaymentStatus(call, call, { name, txid: row.txid, spentBy: child.txid, ...overrides });
  return { ...lab, child, parentRaw, childRaw, check };
}

test('invalid spend lookup options fail before any wallet or node read', async () => {
  const { row, calls, check } = payments();
  for (const spentBy of [null, false, '', [otherId], row.txid, otherId + '0']) {
    await assert.rejects(check({ spentBy }), refused);
  }
  for (const flags of [{ change: false }, { reconcile: false }, { compare: otherId }]) {
    await assert.rejects(check(flags), refused);
  }
  assert.deepEqual(calls, []);
});

for (const mined of [false, true]) {
  test('a ' + (mined ? 'confirmed' : 'pending') + ' change spend leaves the parent debit intact', async () => {
    const { row, child, check, calls, call } = payments({ mined });
    const base = await readPaymentStatus(call, call, { name, txid: row.txid, change: true });
    assert.equal(base.changeOutput.status, mined ? 'spent-on-chain' : 'spent-in-pool');
    assert.deepEqual(await check(), {
      ...base,
      changeSpend: {
        txid: child.txid, status: mined ? 'confirmed' : 'pending', confirmations: Number(mined),
        blockHash: mined ? tip : null, amountSats: 100_000_000, feeSats: 2910,
        changeSats: 349_994_180, inputCount: 1,
      },
    });
    assert.ok(calls.every(method => method.startsWith('get') || method === 'help'));
  });
}

test('a second child input can be the change and the saved confirmation belongs to the parent', async () => {
  const { child, check } = payments({ extra: true, mined: true });
  const view = await check({ previousBlock: parentBlock });
  assert.deepEqual(view.previousBlock, { hash: parentBlock, height: 101, active: true, outcome: 'unchanged' });
  assert.deepEqual(view.changeSpend, {
    txid: child.txid, status: 'confirmed', confirmations: 1, blockHash: tip,
    amountSats: 100_000_000, feeSats: 5626, changeSats: 449_991_464, inputCount: 2,
  });
  await assert.rejects(check({ previousBlock: tip }), refused);
});

test('a separately verified payment of the right value cannot substitute for the change spend', async () => {
  const { check, child, call } = payments({ mined: true, unrelated: true });
  const childView = await readPaymentStatus(call, call, { name, txid: child.txid, reconcile: true });
  assert.equal(childView.status, 'confirmed');
  await assert.rejects(check(), refused);
});

test('the first pool lookup must name this child even when both IDs are in the pool', async () => {
  const { pool, handlers, check, row } = payments();
  pool.txids.push(otherId);
  const spend = handlers.gettxspendingprevout;
  let first = true;
  handlers.gettxspendingprevout = points => {
    if (points[0].txid !== row.txid || !first) return spend(points);
    first = false;
    return [{ ...points[0], spendingtxid: otherId }];
  };
  await assert.rejects(check(), refused);
  assert.equal(first, false);
});

test('a pending parent can show a pool spend but cannot verify a confirmed funding history', async () => {
  const { row, point, handlers, pool, unspent, call } = funded();
  pool.txids.push(otherId);
  handlers.gettxout = (id, n, includePool) => id === point.txid && !includePool ? unspent : null;
  handlers.gettxspendingprevout = ([input]) => [{
    ...input, spendingtxid: input.txid === point.txid ? row.txid : otherId,
  }];
  const args = { name, txid: row.txid, change: true };
  const view = await readPaymentStatus(call, call, args);
  assert.equal(view.status, 'pending');
  assert.equal(view.changeOutput.status, 'spent-in-pool');
  await assert.rejects(readPaymentStatus(call, call, { ...args, spentBy: otherId }), refused);
});

test('a confirmed payment without change cannot fund a change spend', async () => {
  const { row, send, handlers, call } = payments({ mined: true });
  const tx = fixture(1, [699_997_090]);
  tx.vout[0].scriptPubKey.address = send.address;
  Object.assign(row, encode(tx));
  send.amount = row.amount = -tx.vout[0].value;
  const { gettransaction, getrawtransaction } = handlers;
  handlers.gettransaction = id => id === row.txid ? row : gettransaction(id);
  handlers.getrawtransaction = (id, ...args) => id === row.txid
    ? activeTransaction(row) : getrawtransaction(id, ...args);
  const args = { name, txid: row.txid, change: true };
  const view = await readPaymentStatus(call, call, args);
  assert.equal(view.changeOutput.status, 'none');
  await assert.rejects(readPaymentStatus(call, call, { ...args, spentBy: otherId }), refused);
});

test('the confirmed child must be mined later than its funding transaction', async () => {
  const { child, childRaw, check } = payments({ mined: true });
  Object.assign(child, { blockheight: 101, blockhash: parentBlock, confirmations: 2 });
  Object.assign(childRaw, { blockhash: parentBlock, confirmations: 2 });
  await assert.rejects(check(), refused);
});

test('the child must have a matching active wallet record and verified funding output', async () => {
  for (const alter of [
    l => l.childRaw.hex = l.row.hex,
    l => l.childRaw.in_active_chain = false,
    l => l.child.details[0].abandoned = true,
    l => l.child.fee = -0.01,
    l => l.parentRaw.vout[1].value += 1e-8,
    l => l.parentRaw.vout[1].scriptPubKey.hex = '5220' + otherId,
    l => l.parentRaw.confirmations--,
  ]) {
    const lab = payments({ mined: true });
    alter(lab);
    await assert.rejects(lab.check(), refused, String(alter));
  }
});

test('a missing child or a changing wallet and pool snapshot yields no payment result', async () => {
  for (const alter of [
    () => { throw Object.assign(new Error('Private details'), { code: -5 }); },
    (lab, count) => { if (count === 2) lab.child.time = 123; },
    lab => lab.pool.mempool_sequence++,
    lab => lab.info.unlocked_until++,
  ]) {
    const lab = payments();
    const history = lab.handlers.gettransaction;
    let count = 0;
    lab.handlers.gettransaction = id => {
      if (id === lab.child.txid) alter(lab, ++count);
      return history(id);
    };
    await assert.rejects(lab.check(), refused, String(alter));
    assert.ok(count > 0);
  }
});
