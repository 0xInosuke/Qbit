// A and C each own one encrypted wallet. B mines and indexes without one.
// Only the lab driver can request the two fixed-value regtest payments.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { reannounce } from '../core/reannounce.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { loadLink } from '../link.mjs';
import { readReceive } from '../wallet/receive.mjs';
import { newRequest, pinRequest, readRequests } from '../wallet/requests.mjs';
import { createReceiveReader } from '../wallet/rpc.mjs';
import { startMiner } from './miner-process.mjs';
import { observeStartup, startupFailure } from './startup-report.mjs';
import { createReturnGate } from './return-gate.mjs';
import { coldLedger, loadSender, startSender } from './return-recovery.mjs';
import {
  emptyMiner, interruptMiner, monitorRelay, relayReceipt, returnSender, trackReturnLink,
} from './return-relay.mjs';
import { observeSpend } from './spend-index.mjs';
import { branchProof, checkWallet, ledger } from './spend-ledger.mjs';

const vm = process.argv.length === 2;
const id = vm ? hostname().at(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : undefined;
const binary = vm ? '/bin/qbitd' : process.argv[3];
const hub = vm ? 4712 : Number(process.argv[5]);
const datadir = vm ? '/data' : process.argv[4];
const root = join(datadir, 'request-book');
const backup = join(datadir, 'before-receipt.dat');
const miner = id === 'B';
const payer = id === 'A';
const emit = (event, data) => console.log('QBIT ' + JSON.stringify({ id, event, boot, ...data }));
let stage = 'startup', wire, node, rpc, index, destination;
let name = payer ? 'sender' : 'receiver';
let secret, wallet, request, saved, funding;
let firstConfirmation = null, lastConfirmation, savedReturn, publishedReturn, renewedReturn;
let rollback, gate, emptySequence, recoveredSequence;
let secondCrash = false;
let restartPort, monitor, sender, senderLink;
let interruptedPool, recoveryLink;

async function launch(peer) {
  const peers = miner ? [] : [peer];
  const port = restartPort ?? (vm ? 4711 : await freePort(peers));
  const start = id === 'C' ? startSender : startP2P;
  node = await observeStartup(binary, () =>
    miner ? startMiner(binary, datadir, port) : start(binary, datadir, { peers, port }));
  rpc = node.rpc;
}

async function links(count, relay = true) {
  const local = /^127\.0\.0\.1:[0-9]+$/;
  await waitFor('private native peers', async () => {
    const peers = await rpc('getpeerinfo');
    return peers.length === count && peers.every(p =>
      p.version > 0 && p.inbound === miner && p.relaytxes && local.test(p.addr) && local.test(p.addrbind) &&
      (!relay || miner || p.minfeefilter <= 0.00002)) && (!wire || wire.snapshot().active.length === count);
  });
}

async function status(withWallet = !miner) {
  const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
  assert.deepEqual(await rpc('listwallets'), withWallet ? [name] : []);
  if (withWallet) {
    const info = await wallet('getwalletinfo');
    assert.deepEqual([info.walletname, info.unlocked_until], [name, 0]);
  }
  return {
    height, tip, chainwork, pending: (await rpc('getrawmempool')).length,
    connections: (await rpc('getpeerinfo')).length, networkactive: (await rpc('getnetworkinfo')).networkactive,
    channels: wire?.snapshot().active, ...(withWallet ? { walletLocked: true } : { walletCount: 0 }),
  };
}

async function at(height, pending, count = miner ? 2 : 1) {
  await waitFor('local ledger and pool', async () => {
    const state = await rpc('getblockchaininfo');
    return state.blocks === height && !state.initialblockdownload && (await rpc('getmempoolinfo')).loaded &&
      (await rpc('getrawmempool')).length === pending;
  });
  await links(count);
  await rpc('syncwithvalidationinterfacequeue');
}

async function unlocked(action) {
  await wallet('walletpassphrase', secret, 60);
  try { return await action(); }
  finally { await wallet('walletlock'); }
}

function backupDigest() {
  const stat = lstatSync(backup);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0 && !(stat.mode & 0o077));
  return createHash('sha256').update(readFileSync(backup)).digest('hex');
}

async function prepareWallet() {
  mkdirSync(root, { mode: 0o700 });
  secret = randomBytes(32).toString('hex');
  await rpc('createwallet', name, false, true, secret);
  wallet = rpc.wallet(name);
  await unlocked(async () => {
    request = await newRequest(wallet, root, payer ? 250_000_000 : 700_000_000);
    if (payer) funding = await wallet('getnewqbitaddress');
  });
  assert.deepEqual(await readRequests(wallet, root), [request]);
  if (payer) return { returnAddress: request.address };
  await wallet('backupwallet', backup);
  saved = backupDigest();
  return { recipient: request.address, backupCreated: true };
}

async function inventory(state, payments) {
  await checkWallet(rpc, wallet, payments, payer, state);
  return walletView(state);
}

async function walletView(state) {
  assert.deepEqual(await readRequests(wallet, root), [request]);
  const { address, expectedSats } = request;
  const reader = createReceiveReader({ datadir, port: node.port, name, address });
  const pinned = pinRequest(reader.wallet, root, { address });
  const view = await readReceive(reader.rpc, pinned.wallet, address, expectedSats);
  assert.deepEqual([view.height, view.tip, view.peers, view.walletLocked, view.stale],
    [state.height, state.tip, state.connections, true, false]);
  const { spendableSats, pendingSats, receive } = view;
  return { spendableSats, pendingSats,
    receive: { ...receive, payments: receive.payments.map(({ time, ...item }) => item) } };
}

async function audit(height, pending, count) {
  await at(height, pending, count);
  const state = await status();
  const payments = await ledger(rpc, state);
  const observation = miner
    ? { index: await index(state, payments.credit, payments.spend) }
    : { wallet: await inventory(state, payments) };
  return { ...state, ...payments, ...observation };
}

async function branchAudit(height, pending, connections = miner && height !== 103 ? 2 : 1) {
  const state = await audit(height, pending, connections);
  if (height === 103) firstConfirmation = state.tip;
  if (secondCrash) state.accounting = await checkReturn(state);
  return { ...state, branch: await branchProof(rpc, state, firstConfirmation) };
}

// Count all outgoing wallet entries, including a possible replacement
// with another transaction ID. Compare net costs with the actual outputs.
async function checkReturn({ spend, pending, tip }, confirmations = 1 - pending, blockHash = pending ? undefined : tip) {
  const sats = amount => Math.round(amount * 1e8);
  const history = await wallet('listtransactions', '*', 10);
  assert.equal(history.length, 2);
  const sends = history.filter(row => row.category === 'send');
  assert.equal(sends.length, 1);
  const [row] = sends;
  const { txid, amountSats, feeSats, changeSats } = spend;
  const record = await wallet('gettransaction', txid);
  assert.deepEqual([row.txid, row.address, row.vout, row.abandoned], [txid, spend.address, 0, false]);
  assert.deepEqual([sats(-record.amount), sats(-record.fee)], [amountSats, feeSats]);
  const debit = sats(-row.amount);
  const fee = sats(-row.fee);
  const change = rollback.credit.amountSats - debit - fee;
  assert.deepEqual([debit, fee, change], [amountSats, feeSats, changeSats]);
  assert.deepEqual([row.confirmations, row.blockhash], [confirmations, blockHash]);
  return { txid, sends: sends.length, debitSats: debit, feeSats: fee, changeSats: change,
    confirmations: row.confirmations, blockHash: row.blockhash ?? null };
}

async function extendWithoutReturn(height) {
  assert.ok(!miner);
  await at(height, 1, 0);
  assert.equal((await rpc('getnetworkinfo')).networkactive, false);
  const pool = await rpc('getrawmempool');
  const { address } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
  // Exclude the known payment explicitly so that the winning branch
  // forces the other two peers to reconsider it for their own pools.
  for (let i = 0; i < 2; i++) await rpc('generateblock', address, []);
  await at(height + 2, 1, 0);
  assert.deepEqual(await rpc('getrawmempool'), pool);
}

async function compete() {
  await extendWithoutReturn(102);
  const state = await status();
  return { ...state, branch: await branchProof(rpc, state, null) };
}

async function replaceConfirmation(height, hash) {
  // Only the disconnected regtest wallet rewinds. B and the other wallet
  // follow accumulated work through their existing private P2P links.
  assert.ok(!miner && hash && rollback);
  await at(height, 0, 0);
  const info = await rpc('getblockchaininfo');
  assert.equal(info.chain, 'regtest');
  assert.equal(info.bestblockhash, hash);
  assert.equal((await rpc('getnetworkinfo')).networkactive, false);
  await rpc('invalidateblock', hash);
  try {
    await extendWithoutReturn(height - 1);
  } finally {
    await rpc('reconsiderblock', hash);
  }
}

// Bind both pool and settlement observations to the same two-block fork.
async function replacementBranch(state) {
  const old = await rpc('getblockheader', lastConfirmation);
  const block104 = await rpc('getblockhash', 104);
  const block105 = await rpc('getblockhash', 105);
  const block106 = await rpc('getblockhash', 106);
  assert.deepEqual([old.height, old.confirmations, old.previousblockhash], [105, -1, block104]);
  assert.equal(block104, rollback.tip);
  assert.notEqual(block105, lastConfirmation);
  assert.ok(BigInt('0x' + state.chainwork) > BigInt('0x' + old.chainwork));
  for (const [hash, parent] of [[block105, block104], [block106, block105]]) {
    const block = await rpc('getblock', hash, 1);
    assert.deepEqual([block.previousblockhash, block.tx.length], [parent, 1]);
  }
  return { block104, orphan: lastConfirmation, block105, block106, orphanConfirmations: old.confirmations };
}

async function replacementProof(height, connections) {
  const settled = height === 107;
  await at(height, settled ? 0 : 1, connections);
  const state = await status();
  const branch = await replacementBranch(state);
  const { block106 } = branch;
  const payments = await ledger(rpc, state);
  assert.deepEqual(payments.spend, rollback.spend);
  assert.deepEqual(payments.credit, rollback.credit);
  const { txid, signedDigest } = payments.spend;
  const proof = { ...state, verified: payments.verified, utxoHash: payments.utxoHash,
    txid, signedDigest, branch, confirmations: Number(settled) };
  if (settled) {
    const block = await rpc('getblock', state.tip, 1);
    assert.equal(block.previousblockhash, block106);
    assert.deepEqual(block.tx.slice(1), [txid]);
    proof.previous = block.previousblockhash;
    savedReturn = state.tip;
  } else {
    assert.equal(state.tip, block106);
  }
  if (!miner) {
    if (settled) {
      const { spendableSats, pendingSats } = await inventory(state, payments);
      const expected = payer ? payments.credit.changeSats + payments.spend.amountSats : payments.spend.changeSats;
      assert.deepEqual([spendableSats, pendingSats], [expected, 0]);
      Object.assign(proof, { spendableSats, pendingSats });
    } else {
      await checkWallet(rpc, wallet, payments, payer, state);
    }
    proof.walletConfirmations = (await wallet('gettransaction', txid)).confirmations;
    assert.equal(proof.walletConfirmations, proof.confirmations);
  }
  return proof;
}

async function inactiveReturn(height, hash, previous) {
  const { txid, signedDigest } = rollback.spend;
  const block = await rpc('getblock', hash, 1);
  assert.deepEqual([block.height, block.previousblockhash, block.confirmations, block.tx.slice(1)],
    [height, previous, -1, [txid]]);
  const former = await rpc('getrawtransaction', txid, true, hash);
  assert.deepEqual([former.in_active_chain, former.blockhash, former.txid], [false, hash, txid]);
  assert.equal(createHash('sha256').update(Buffer.from(former.hex, 'hex')).digest('hex'), signedDigest);
  return { height, hash, previous, active: false };
}

async function emptyChild(height, parent, tipHeight) {
  const block = await rpc('getblock', await rpc('getblockhash', height), 1);
  assert.deepEqual([block.height, block.previousblockhash, block.confirmations, block.tx.length],
    [height, parent, tipHeight - height + 1, 1]);
  return block;
}

// A replacement has two empty blocks and the same parent as the
// displaced payment. Verify both branches using this node's own RPC.
async function replacementPair(height, hash, parent, tipHeight) {
  const inclusion = await inactiveReturn(height, hash, parent);
  const first = await emptyChild(height, parent, tipHeight);
  assert.notEqual(first.hash, hash);
  const second = await emptyChild(height + 1, first.hash, tipHeight);
  return { inclusion, first, second };
}

// Follow the winning branch and verify the signed bytes in each displaced block.
async function returnHistory(height, branch) {
  const { inclusion: orphan, first: replacement, second: parent } =
    await replacementPair(107, savedReturn, branch.block106, height);
  let inclusion = orphan;
  let tip = parent;
  const history = {};
  if (height >= 110) {
    history.block107 = replacement.hash;
    history.orphan107 = orphan.hash;
    ({ inclusion, second: tip } = await replacementPair(109, publishedReturn, parent.hash, height));
  }
  if (height >= 112) {
    history.block109 = tip.previousblockhash;
    history.orphan109 = inclusion.hash;
    ({ inclusion, second: tip } = await replacementPair(111, renewedReturn, tip.hash, height));
  }
  return { history, inclusion, replacement, parent, tip };
}

async function returnProof(height, connections) {
  const settled = [109, 111, 113].includes(height);
  const confirmations = Number(settled);
  await at(height, 1 - confirmations, connections);
  const state = await status();
  const branch = await replacementBranch(state);
  const { txid, signedDigest } = rollback.spend;
  const { history, inclusion, replacement, parent, tip: lastEmpty } = await returnHistory(height, branch);
  let tip = lastEmpty;
  if (settled) {
    const previous = tip.hash;
    tip = await rpc('getblock', state.tip, 1);
    assert.deepEqual([tip.previousblockhash, tip.confirmations, tip.tx.slice(1)], [previous, 1, [txid]]);
    const active = await rpc('getrawtransaction', txid, true, tip.hash);
    assert.deepEqual([active.in_active_chain, active.blockhash, active.confirmations], [true, tip.hash, 1]);
    if (height === 109) {
      publishedReturn ??= tip.hash;
      assert.equal(publishedReturn, tip.hash);
    } else if (height === 111) {
      renewedReturn ??= tip.hash;
      assert.equal(renewedReturn, tip.hash);
    }
  }
  assert.equal(tip.hash, state.tip);

  // Reconstruct the signed payment from the pool or from the active tip.
  const payments = await ledger(rpc, state);
  assert.deepEqual(payments.spend, rollback.spend);
  assert.deepEqual(payments.credit, rollback.credit);
  const proof = {
    ...state, verified: payments.verified, utxoHash: payments.utxoHash, txid, signedDigest, branch,
    previous: tip.previousblockhash, tipTransactions: tip.tx.length, replacementTransactions: replacement.tx.length,
    confirmations, inclusion, ...history,
  };
  if (height === 109) {
    Object.assign(proof, { replacement: replacement.hash, parentTransactions: parent.tx.length,
      feeSats: payments.spend.feeSats });
  } else if (height >= 110) {
    proof.feeSats = payments.spend.feeSats;
  }
  if (!miner) {
    const { spendableSats, pendingSats } = await inventory(state, payments);
    const retained = payer ? payments.credit.changeSats : 0;
    const output = payer ? payments.spend.amountSats : payments.spend.changeSats;
    assert.deepEqual([spendableSats, pendingSats], settled ? [retained + output, 0] : [retained, output]);
    if (!payer) {
      const debit = await checkReturn({ ...state, ...payments });
      if (height >= 111) proof.debit = debit;
    }
    const { confirmations: walletConfirmations } = await wallet('gettransaction', txid);
    assert.equal(walletConfirmations, confirmations);
    Object.assign(proof, { spendableSats, pendingSats, walletConfirmations });
  }
  assert.deepEqual(await rpc('getrawmempool'), settled ? [] : [txid]);
  assert.equal(await rpc('getbestblockhash'), state.tip);
  return proof;
}

// Read the payment at its own height. Only coinbase transactions may
// appear in the later blocks of these private confirmation trials.
async function activeReturn(state, height, previous) {
  const { credit, spend } = rollback;
  const { txid, signedDigest } = spend;
  const confirmations = state.height - height + 1;
  const hash = await rpc('getblockhash', height);
  const block = await rpc('getblock', hash, 1);
  assert.deepEqual([block.height, block.confirmations, block.previousblockhash, block.tx.slice(1)],
    [height, confirmations, previous, [txid]]);
  const descendants = [];
  let tip = block;
  for (let next = height + 1; next <= state.height; next++) {
    tip = await emptyChild(next, tip.hash, state.height);
    descendants.push(tip.hash);
  }
  assert.equal(tip.hash, state.tip);
  const tx = await rpc('getrawtransaction', txid, true, hash);
  const digest = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
  assert.deepEqual([tx.txid, tx.in_active_chain, tx.blockhash, tx.confirmations, digest(tx.hex)],
    [txid, true, hash, confirmations, signedDigest]);
  assert.equal(await rpc('gettxout', credit.txid, 0, false), null);
  for (const [vout, address, amount] of [
    [0, spend.address, spend.amountSats], [1, spend.changeAddress, spend.changeSats],
  ]) {
    const coin = await rpc('gettxout', txid, vout, true);
    assert.deepEqual([coin.bestblock, coin.confirmations, coin.scriptPubKey.address, Math.round(coin.value * 1e8)],
      [state.tip, confirmations, address, amount]);
  }
  const verified = await rpc('verifychain', 4, 0);
  const coins = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.deepEqual([verified, coins.bestblock], [true, state.tip]);
  const proof = {
    ...state, verified, utxoHash: coins.hash_serialized_3, txid, signedDigest,
    previous: tip.previousblockhash, tipTransactions: tip.tx.length, confirmations: tx.confirmations,
    activeInclusion: { height, hash, previous, active: tx.in_active_chain }, descendants,
  };
  if (!miner) {
    const record = await wallet('gettransaction', txid);
    assert.deepEqual([record.blockhash, record.confirmations, record.walletconflicts, digest(record.hex)],
      [hash, confirmations, [], signedDigest]);
    const { spendableSats, pendingSats } = await walletView(state);
    const expected = payer ? credit.changeSats + spend.amountSats : spend.changeSats;
    assert.deepEqual([spendableSats, pendingSats], [expected, 0]);
    Object.assign(proof, { spendableSats, pendingSats, walletConfirmations: record.confirmations });
  }
  assert.equal(await rpc('getbestblockhash'), state.tip);
  return proof;
}

async function advancedProof() {
  await at(108, 0);
  const state = await status();
  const branch = await replacementBranch(state);
  const { activeInclusion, descendants, ...proof } = await activeReturn(state, 107, branch.block106);
  assert.deepEqual(descendants, [state.tip]);
  return { ...proof, branch, inclusion: activeInclusion };
}

async function depthProof(height) {
  await at(height, 0);
  const state = await status();
  assert.equal(state.height, height);
  const branch = await replacementBranch(state);
  const { history, inclusion, replacement, tip } = await returnHistory(height, branch);
  const proof = await activeReturn(state, 113, tip.hash);
  if (id === 'C') {
    proof.debit = await checkReturn({ ...state, spend: rollback.spend },
      proof.confirmations, proof.activeInclusion.hash);
  }
  assert.deepEqual(await rpc('getrawmempool'), []);
  assert.equal(await rpc('getbestblockhash'), state.tip);
  return { ...proof, ...history, branch, inclusion,
    replacementTransactions: replacement.tx.length, feeSats: rollback.spend.feeSats };
}

async function restore() {
  assert.equal(name, 'receiver');
  assert.ok(saved && saved === backupDigest());
  await rpc('unloadwallet', name);
  assert.deepEqual(await rpc('listwallets'), []);
  name = 'restored';
  const loaded = await rpc('restorewallet', name, backup);
  assert.equal(loaded.name, name);
  wallet = rpc.wallet(name);
  assert.ok(saved === backupDigest());
  return { ...await audit(102, 0), originalUnloaded: true, backupUnchanged: true, restoredIntoNewWallet: true };
}

async function send(address) {
  assert.equal(name, payer ? 'sender' : 'restored');
  assert.match(address, /^qbcrt1z[ac-hj-np-z02-9]{58}$/);
  assert.equal((await wallet('getaddressinfo', address)).ismine, false);
  const sent = await unlocked(() => wallet('sendqbit', address, payer ? 7 : 2.5, 2));
  secret = undefined;
  assert.deepEqual([sent.sent, sent.inputs, sent.vsize, Math.round(sent.fee * 1e8)], [true, 1, 1455, 2910]);
  assert.deepEqual(await rpc('getrawmempool'), [sent.txid]);
  return { ...await status(), txid: sent.txid };
}

async function recover(command, target) {
  assert.equal(id, 'C');
  assert.equal(name, 'restored');
  assert.ok(rollback && firstConfirmation && !secret);
  switch (command) {
    case 'crash':
    case 'crash-again': {
      assert.ok(!secondCrash && wallet);
      secondCrash = command === 'crash-again';
      assert.equal(Boolean(gate), secondCrash);
      let isolation;
      if (secondCrash) {
        const { networkactive, connections } = await status();
        assert.deepEqual([networkactive, connections, gate.forwarded], [false, 0, 0]);
        isolation = { networkactive, connections, forwarded: gate.forwarded };
      }
      const result = await node.interrupt(rollback);
      if (secondCrash) assert.equal(result.sequence, recoveredSequence);
      node = rpc = wallet = undefined;
      if (wire) await waitFor('sender channel closure', () => !wire.snapshot().active.length);
      return { ...result, ...isolation };
    }
    case 'cold':
    case 'cold-again': {
      assert.ok(!node && Boolean(gate) === secondCrash);
      assert.equal(command === 'cold-again', secondCrash);
      // Keep the same blocker bound across both daemon launches. Only
      // rejoin can enable it, and its counter never resets in between.
      gate ??= await createReturnGate(hub);
      await launch(gate.port);
      const baseline = await coldLedger(rpc, gate, datadir, rollback);
      emptySequence = baseline.sequence;
      assert.equal(emptySequence, 1);
      await links(0);
      return { ...await status(false), ...baseline };
    }
    case 'recovered':
    case 'recovered-again': {
      assert.equal(command === 'recovered-again', secondCrash);
      const result = await loadSender(rpc, gate, datadir, emptySequence, rollback.spend.txid);
      recoveredSequence = result.sequence;
      wallet = rpc.wallet(name);
      const after = await branchAudit(104, 1, 0);
      assert.deepEqual(after.wallet, rollback.wallet);
      assert.deepEqual(after.spend, rollback.spend);
      assert.equal(gate.forwarded, 0);
      return { ...after, ...result };
    }
    case 'rejoin': {
      assert.ok(wallet && gate.forwarded === 0);
      await gate.enable();
      assert.equal(await rpc('setnetworkactive', true), true);
      await links(1);
      // Core 32.1 omits startingheight. The controller selects the wait
      // condition only. C must still learn the block and tip from B.
      assert.ok(target === '104' || target === '105');
      const height = Number(target);
      await at(height, height === 104 ? 1 : 0);
      const [{ bytesrecv_per_msg: bytes }] = await rpc('getpeerinfo');
      const blockBytes = (bytes.block ?? 0) + (bytes.cmpctblock ?? 0);
      assert.equal(blockBytes > 0, height === 105);
      assert.ok(gate.forwarded > 0);
      if (height === 104) sender = returnSender(rpc, name, rollback.spend);
      return { ...await status(), blockBytes, forwarded: gate.forwarded };
    }
  }
}

function unresolvedCalls(allowDeferred) {
  const { replyWithheld, dispatchDeferred, sendCalls } = sender.counters();
  if (dispatchDeferred) assert.ok(allowDeferred && !replyWithheld && sendCalls === 0);
  else assert.ok(replyWithheld && sendCalls === 1);
  return sendCalls;
}

// A remains isolated throughout this branch. B observes the new link
// independently. An empty pool never authorizes a send on its own.
async function droppedStep(command) {
  if (miner) {
    if (command === 'observe-replacement') {
      await at(104, 0, 1);
      monitor = await monitorRelay(rpc, rollback.spend, monitor.connection);
      const observation = await monitor.observe();
      assert.equal(observation.automatic, false);
      return { ...await status(), ...observation, peerChanged: true, delivery: 'unknown' };
    }
    const injected = command === 'recheck-arrival';
    assert.ok(injected || command === 'recheck-replacement');
    assert.ok(monitor.connection.replaced);
    // Only the injection waits for a real transaction on the new connection.
    if (injected) await at(104, 1, 1);
    const check = await monitor.recheck();
    if (injected) assert.ok(check.retrySuppressed);
    return { ...await status(), ...check, delivery: check.retrySuppressed ? 'received' : 'unknown' };
  }

  assert.ok(id === 'C' && !secret && name === 'restored');
  const releasePending = command === 'release-deferred' || command === 'release-racing';
  const sendCalls = unresolvedCalls(command === 'drop-return' || releasePending);
  assert.ok((await status()).walletLocked);
  if (command === 'drop-return') {
    assert.ok(gate.outboundPaused);
    await senderLink.held();
    assert.equal(await rpc('setnetworkactive', false), false);
    gate.discardOutbound();
    await at(104, 1, 0);
    return { ...await status(), ...await senderLink.detached(), sendCalls,
      outboundPaused: gate.outboundPaused, discarded: true, txReceivedBytes: 0, txSentBytes: 0 };
  }

  assert.ok(senderLink.replaced && !gate.outboundPaused);
  if (releasePending) {
    const attempt = await sender.release(senderLink, { race: command === 'release-racing' });
    return { ...await status(), ...attempt };
  }
  if (command === 'hold-return') {
    return { ...await status(), ...await senderLink.unsent(), sendCalls, samePeer: true };
  }
  // The ordinary retry never waits. In the controlled run, let Core
  // actually relay the first payment before reaching the same send guard.
  if (command === 'guard-return') {
    await waitFor('transaction traffic on the new link', senderLink.retryTraffic);
  } else {
    assert.equal(command, 'reannounce-return');
  }
  const attempt = await sender.reissue(senderLink, true);
  return { ...await status(), ...attempt };
}

async function reconnectStep(command) {
  const connection = miner ? monitor.connection : senderLink;
  assert.ok(connection);
  if (command === 'receipt-interrupted') {
    assert.ok(miner);
    await at(104, 1, 1);
    // Record only counters here. B will read the signed bytes after rejoin.
    return { ...await status(), ...await connection.traffic() };
  }
  const disconnect = command === 'return-disconnected' || command === 'miner-unlinked';
  const extra = {};
  if (miner) {
    assert.equal(command, disconnect ? 'miner-unlinked' : 'receipt-recovered');
  } else {
    assert.equal(id, 'C');
    assert.equal(command, disconnect ? 'return-disconnected' : 'return-reconnected');
    assert.ok(!gate.outboundPaused);
    extra.sendCalls = unresolvedCalls(!disconnect && connection.dropped);
    assert.equal(await rpc('setnetworkactive', !disconnect), !disconnect);
  }
  if (command === 'miner-unlinked') {
    await links(0);
    return { ...await status(), ...await connection.detached() };
  }
  await at(104, 1, disconnect ? 0 : 1);
  if (command === 'return-reconnected' && connection.dropped) {
    senderLink = await connection.replace();
    return { ...await status(), ...await senderLink.unsent(), ...extra, peerChanged: true };
  }
  const proof = disconnect ? await connection.detached() : await connection.recover();
  return { ...await status(), ...proof, ...extra };
}

async function relayStep(command) {
  assert.ok(rollback && firstConfirmation);
  const { spend } = rollback;
  switch (command) {
    case 'miner-crash': {
      assert.ok(miner && !restartPort);
      await links(0);
      restartPort = node.p2pPort;
      const result = await interruptMiner(node, datadir, rollback);
      node = rpc = undefined;
      return result;
    }
    case 'miner-cold': {
      assert.ok(miner && restartPort && !node);
      await launch();
      const ledgerState = await emptyMiner(rpc, datadir, rollback);
      await links(0);
      return { ...await status(), ...ledgerState };
    }
    case 'observe-relay': {
      assert.ok(miner && restartPort && !monitor);
      await links(1);
      monitor = await monitorRelay(rpc, spend);
      const observation = await monitor.observe();
      return { ...await status(), ...observation };
    }
    case 'recheck-late':
    case 'recheck-relay': {
      assert.ok(miner && monitor);
      // Only the controlled exercise waits for the deliberately released
      // transaction. The normal path samples the current pool immediately.
      if (command === 'recheck-late') await at(104, 1, 1);
      const decision = await monitor.recheck();
      return { ...await status(), ...decision };
    }
    case 'receipt-pending': {
      assert.ok(miner && monitor);
      const pending = await monitor.pendingReceipt();
      return { ...await status(), ...pending };
    }
    case 'resume-return': {
      assert.ok(id === 'C' && gate.outboundPaused);
      const { replyWithheld, sendCalls } = sender.counters();
      assert.ok(replyWithheld && sendCalls === 1);
      gate.resumeOutbound();
      const { txid, signedDigest } = spend;
      return { ...await status(), txid, signedDigest, sendCalls,
        outboundPaused: gate.outboundPaused, delivery: 'unknown' };
    }
    case 'defer-return':
    case 'retry-without-reply':
    case 'release-return':
    case 'retry-return': {
      assert.ok(id === 'C' && gate.forwarded > 0 && sender && !secret && name === 'restored');
      await at(104, 1, 1);
      assert.ok((await status()).walletLocked);
      if (command === 'retry-without-reply' || command === 'defer-return') {
        senderLink = await trackReturnLink(rpc, spend, false);
        gate.pauseOutbound();
        const attempt = command === 'defer-return'
          ? await sender.defer()
          : await sender.request('retry', { withholdReply: true });
        return { ...await status(), ...attempt, outboundPaused: gate.outboundPaused };
      }
      const result = await sender.request(command === 'release-return' ? 'release' : 'retry');
      return { ...await status(), ...result };
    }
    case 'relay-received':
    case 'relay-sent': {
      assert.equal(id, command === 'relay-received' ? 'B' : 'C');
      await at(104, 1, 1);
      const receipt = miner ? await monitor.received() : await relayReceipt(rpc, spend, false, false, senderLink?.id);
      if (!miner && senderLink) await senderLink.traffic();
      const replaced = miner ? monitor.connection.replaced : senderLink?.replaced;
      const proof = replaced ? { samePeer: true, ...(miner && { delivery: 'received' }) } : {};
      return { ...await status(), ...receipt, ...proof, ...(!miner && sender.counters()) };
    }
  }
}

// C kept its wallet and pool across four forks. Its sequence is unrelated
// to B's fresh pool. Pin the original bytes and this single new link.
async function announceFromWallet() {
  assert.ok(id === 'C' && !secret && name === 'restored' && !recoveryLink);
  const { txid, signedDigest, amountSats, feeSats, vsize } = rollback.spend;
  await returnProof(110, 1);
  recoveryLink = await trackReturnLink(rpc, rollback.spend, false);
  await recoveryLink.held();
  let sendCalls = 0;
  const counted = async (method, ...args) => {
    if (method === 'sendrawtransaction') {
      assert.equal(++sendCalls, 1);
      assert.equal(createHash('sha256').update(Buffer.from(args[0], 'hex')).digest('hex'), signedDigest);
    }
    return rpc(method, ...args);
  };
  counted.wallet = rpc.wallet;
  const preview = await reannounce(counted, name, txid);
  assert.deepEqual(preview, { txid, amountSats, feeSats, vsize, peers: 1, announced: false });
  assert.equal(sendCalls, 0);
  const sent = await reannounce(counted, name, txid, { confirm: true });
  assert.deepEqual(sent, { ...preview, announced: true });
  assert.equal(sendCalls, 1);
  return { ...await status(), ...sent, signedDigest, previewOnly: true, sendCalls };
}

async function poolStep(command) {
  assert.ok(rollback && publishedReturn);
  const { spend } = rollback;
  if (command === 'pool-announce') return announceFromWallet();
  if (command === 'pool-sent') {
    assert.ok(id === 'C' && recoveryLink);
    const { txid, signedDigest } = spend;
    return { ...await status(), txid, signedDigest, ...await recoveryLink.traffic() };
  }
  assert.ok(miner);
  if (command === 'pool-crash') {
    assert.ok(!restartPort && !interruptedPool);
    const { tip, utxoHash } = await returnProof(110, 0);
    interruptedPool = { tip, utxoHash, spend, credit: rollback.credit };
    restartPort = node.p2pPort;
    const result = await interruptMiner(node, datadir, interruptedPool);
    node = rpc = undefined;
    return result;
  }
  assert.ok(interruptedPool && restartPort);
  if (command === 'pool-cold') {
    assert.ok(!node);
    await launch();
    const proof = await emptyMiner(rpc, datadir, interruptedPool);
    await links(0);
    return { ...await status(), ...proof };
  }
  if (command === 'pool-empty') {
    assert.ok(!recoveryLink);
    await at(110, 0, 1);
    recoveryLink = await trackReturnLink(rpc, spend, true);
    const receipt = await relayReceipt(rpc, spend, true, true, recoveryLink.id);
    assert.equal(receipt.txid, null);
    return { ...await status(), ...receipt };
  }
  assert.ok(command === 'pool-received' && recoveryLink);
  await at(110, 1, 1);
  const receipt = await relayReceipt(rpc, spend, true, false, recoveryLink.id);
  return { ...await status(), ...receipt, samePeer: true };
}

async function step(command, arg) {
  switch (command) {
    case 'fund':
      assert.ok(payer);
      await rpc('generatetoaddress', 1, funding);
      await rpc('generatetoaddress', 100, destination);
      break;
    case 'connected': await at(101, 0); break;
    case 'pay': assert.ok(payer); return send(arg);
    case 'credit-pending': return audit(101, 1);
    case 'isolate-payer':
    case 'restore-payer': {
      assert.ok(payer && rollback);
      const online = command === 'restore-payer';
      assert.equal(await rpc('setnetworkactive', online), online);
      await at(104, 1, online ? 1 : 0);
      break;
    }
    case 'drop-return':
    case 'observe-replacement':
    case 'recheck-arrival':
    case 'release-deferred':
    case 'release-racing':
    case 'guard-return':
    case 'recheck-replacement':
    case 'hold-return':
    case 'reannounce-return': return droppedStep(command);
    case 'receipt-interrupted':
    case 'return-disconnected':
    case 'miner-unlinked':
    case 'return-reconnected':
    case 'receipt-recovered': return reconnectStep(command);
    case 'miner-crash':
    case 'miner-cold':
    case 'observe-relay':
    case 'recheck-late':
    case 'recheck-relay':
    case 'defer-return':
    case 'retry-without-reply':
    case 'receipt-pending':
    case 'resume-return':
    case 'release-return':
    case 'retry-return':
    case 'relay-received':
    case 'relay-sent': return relayStep(command);
    case 'disconnect':
    case 'reconnect': {
      assert.ok(!miner);
      const online = command === 'reconnect';
      assert.equal(await rpc('setnetworkactive', online), online);
      await links(online ? 1 : 0);
      break;
    }
    case 'still-down':
    case 'sender-down':
    case 'one-peer':
      assert.ok(miner);
      await links(1);
      break;
    case 'first-confirmed': return branchAudit(103, 0);
    case 'compete': return compete();
    case 'rolled-back':
      rollback = await branchAudit(104, 1);
      return rollback;
    case 'crash':
    case 'crash-again':
    case 'cold':
    case 'cold-again':
    case 'recovered':
    case 'recovered-again':
    case 'rejoin': return recover(command, arg);
    case 'mined-away':
      assert.ok(payer);
      await at(105, 0);
      break;
    case 'reconfirmed': {
      const observed = await branchAudit(105, 0);
      lastConfirmation = observed.tip;
      return observed;
    }
    case 'displace':
      await replaceConfirmation(105, lastConfirmation);
      return replacementProof(106, 0);
    case 'displaced': return replacementProof(106, miner ? 2 : 1);
    case 'reconciled': return replacementProof(107, miner ? 2 : 1);
    case 'supersede':
      await replaceConfirmation(107, savedReturn);
      return returnProof(108, 0);
    case 'superseded': return returnProof(108, miner ? 2 : 1);
    case 'resettled': return returnProof(109, miner ? 2 : 1);
    case 'revoke':
      await replaceConfirmation(109, publishedReturn);
      return returnProof(110, 0);
    case 'revoked': return returnProof(110, miner ? 2 : 1);
    case 'pool-crash':
    case 'pool-cold':
    case 'pool-empty':
    case 'pool-announce':
    case 'pool-received':
    case 'pool-sent': return poolStep(command);
    case 'pool-confirmed': return returnProof(111, miner ? 2 : 1);
    case 'displace-renewal':
      await replaceConfirmation(111, renewedReturn);
      return returnProof(112, 0);
    case 'renewal-displaced': return returnProof(112, miner ? 2 : 1);
    case 'return-confirmed': return returnProof(113, miner ? 2 : 1);
    case 'return-depth-114':
    case 'return-depth-115':
    case 'return-depth-116': return depthProof(Number(command.split('-').at(-1)));
    case 'extend-return': {
      assert.ok(miner && rollback && renewedReturn);
      const height = await rpc('getblockcount');
      assert.ok(height >= 113 && height <= 115);
      await at(height, 0);
      await rpc('generateblock', destination, []);
      await at(height + 1, 0);
      break;
    }
    case 'advanced': return advancedProof();
    case 'advance-tip':
      assert.ok(miner && rollback && lastConfirmation);
      await at(107, 0);
      await rpc('generateblock', destination, []);
      await at(108, 0);
      break;
    case 'mine-reconfirmation':
    case 'mine-pool':
    case 'mine-return':
    case 'mine-again': {
      assert.ok(miner && rollback && lastConfirmation);
      const height = {
        'mine-again': 106, 'mine-return': 108, 'mine-pool': 110, 'mine-reconfirmation': 112,
      }[command];
      await at(height, 1);
      assert.deepEqual(await rpc('getrawmempool'), [rollback.spend.txid]);
      await rpc('generatetoaddress', 1, destination);
      await at(height + 1, 0);
      break;
    }
    case 'remine':
      if (restartPort) await at(104, 1, 2);
      // Fall through to the normal wallet-free mining path.
    case 'mine-credit':
    case 'mine-spend':
      assert.ok(miner);
      await rpc('generatetoaddress', 1, destination);
      break;
    case 'credited': return audit(102, 0);
    case 'restore': assert.equal(id, 'C'); return restore();
    case 'spend': assert.equal(id, 'C'); return send(arg);
    case 'spend-pending': return audit(102, 1);
    case 'settled': return audit(103, 0);
    default: throw new Error('Unexpected step');
  }
  return status();
}

async function main() {
  assert.ok(['A', 'B', 'C'].includes(id));
  const link = vm ? loadLink('/link') : undefined;
  if (vm) {
    assert.ok(lstatSync(datadir).isDirectory() && lstatSync(datadir).uid === process.geteuid());
    chmodSync(datadir, 0o700);
    wire = await startWireLink('/link', '10.17.17.2');
  }
  await launch(hub);
  // Keep the same explorer and block cache when B's RPC endpoint rotates.
  if (miner) index = observeSpend((...args) => rpc(...args));
  if (miner || payer) {
    ({ address: destination } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex')));
  }
  const ready = miner ? {} : await prepareWallet();
  if (!miner) await links(1, false);
  emit('ready', {
    kernel: release(), node: process.version, core: node.version, ip: link?.host, peers: link?.remotes,
    offline: vm ? !(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1) : undefined,
    endpoint: vm ? undefined : node.p2pPort, ...ready, ...await status(),
  });
  for await (const event of createInterface({ input: process.stdin, terminal: false })) {
    const [command, arg] = event.split(' ');
    stage = command;
    if (command === 'halt') {
      if (miner) await links(0);
      const final = await status();
      assert.equal(await node.shutdown(), 0);
      node = undefined;
      await wire?.close();
      wire = undefined;
      emit(event, { ...final, daemonStopped: true });
      return;
    }
    emit(event, await step(command, arg));
  }
}

try { await main(); }
catch (error) {
  const frame = error.stack?.match(/(spend-guest|spend-index|spend-ledger|return-recovery|return-gate|return-relay|reannounce|miner-process|interrupt-recovery|receive|snapshot|requests|rpc)\.mjs:(\d+):/);
  const detail = startupFailure(error);
  emit('error', { stage, file: frame?.[1], line: frame?.[2], ...(detail.startup ? detail : { code: error.code }) });
  process.exitCode = 1;
} finally {
  if (node) await node.shutdown();
  await gate?.close();
  if (wire) await wire.close();
  process.stdin.destroy();
}
