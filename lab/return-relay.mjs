// Check a payment on the only live link, independent of the RPC that may
// request its announcement. Neither wallet data nor raw bytes leave the guest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor } from '../core/p2p-node.mjs';
import { reannounce } from '../core/reannounce.mjs';
import { interruptForRecovery } from './interrupt-recovery.mjs';

const windowMs = 15_000;
const wireBytes = 5_428;

function noDump(dir) {
  const path = join(dir, 'regtest', 'mempool.dat');
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
}

async function pool(rpc, { txid, signedDigest }, allowEmpty = false) {
  const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
  if (allowEmpty && txids.length === 0) return { sequence, txid: null, signedDigest: null };
  assert.deepEqual(txids, [txid]);
  const hex = await rpc('getrawtransaction', txid);
  assert.equal(createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex'), signedDigest);
  return { sequence, txid, signedDigest };
}

export async function interruptMiner(node, dir, rollback) {
  const { rpc } = node;
  const { tip, utxoHash, spend } = rollback;
  assert.equal(await rpc('setnetworkactive', false), false);
  const { networkactive, connections } = await rpc('getnetworkinfo');
  assert.deepEqual([networkactive, connections], [false, 0]);
  assert.equal(await rpc('getbestblockhash'), tip);
  const payment = await pool(rpc, spend);
  await interruptForRecovery(node, dir);
  assert.equal(lstatSync(join(dir, 'regtest', '.cookie'), { throwIfNoEntry: false }), undefined);
  noDump(dir);
  return { ...payment, networkactive, connections, signal: 'SIGKILL',
    noDump: true, cookieCleared: true, lastTip: tip, utxoHash };
}

export async function emptyMiner(rpc, dir, { tip, utxoHash, credit, spend }) {
  await waitFor('miner pool initialization', async () => (await rpc('getmempoolinfo')).loaded);
  await rpc('syncwithvalidationinterfacequeue');
  noDump(dir);
  assert.deepEqual(await rpc('getrawmempool', false, true), { txids: [], mempool_sequence: 1 });
  assert.deepEqual(await rpc('listwallets'), []);
  const coin = await rpc('gettxout', credit.txid, 0, true);
  assert.deepEqual([coin.bestblock, coin.value, coin.scriptPubKey.address], [tip, 7, credit.address]);
  for (const vout of [0, 1]) assert.equal(await rpc('gettxout', spend.txid, vout, true), null);
  assert.equal(await rpc('verifychain', 4, 0), true);
  const coins = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.deepEqual([coins.bestblock, coins.hash_serialized_3], [tip, utxoHash]);
  return { utxoHash, verified: true, sequence: 1, noDump: true, inputUnspent: true, outputsAbsent: true };
}

async function link(rpc, miner) {
  const peers = await rpc('getpeerinfo');
  assert.equal(peers.length, 1);
  const [peer] = peers;
  assert.ok(peer.inbound === miner && peer.version > 0 && peer.relaytxes);
  return peer;
}

export async function relayReceipt(rpc, spend, miner, allowEmpty = false, peerId) {
  let payment = await pool(rpc, spend, allowEmpty);
  let peer = await link(rpc, miner);
  if (peerId !== undefined) assert.equal(peer.id, peerId);
  // An empty read can become stale while querying the wire counters. Only
  // accept the original transaction or a second, still empty, pool read.
  if (!payment.txid) {
    assert.equal(payment.sequence, 1);
    payment = await pool(rpc, spend, true);
    if (payment.txid) {
      const previous = peer.id;
      peer = await link(rpc, miner);
      assert.equal(peer.id, previous);
    }
  }
  const txReceivedBytes = peer.bytesrecv_per_msg.tx ?? 0;
  const txSentBytes = peer.bytessent_per_msg.tx ?? 0;
  const bytes = payment.txid ? wireBytes : 0;
  assert.deepEqual([payment.sequence, txReceivedBytes, txSentBytes],
    [payment.txid ? 2 : 1, miner ? bytes : 0, miner ? 0 : bytes]);
  return { ...payment, txReceivedBytes, txSentBytes };
}

function noTransfer(peer) {
  assert.equal(peer.bytesrecv_per_msg.tx ?? 0, 0);
  assert.equal(peer.bytessent_per_msg.tx ?? 0, 0);
}

// The paused stream either resumes and transfers a transaction or gets
// discarded. Only the first case can leave a receipt on the old link.
export async function trackReturnLink(rpc, spend, miner) {
  return pinnedLink(rpc, spend, miner, await link(rpc, miner));
}

function pinnedLink(rpc, spend, miner, { id }, replaced = false) {
  assert.ok(Number.isSafeInteger(id) && id >= 0);
  let phase = 'connected';

  async function current() {
    const peer = await link(rpc, miner);
    assert.equal(peer.id, id);
    return peer;
  }

  async function held() {
    assert.equal(phase, 'connected');
    noTransfer(await current());
    phase = 'held';
  }

  async function traffic() {
    assert.ok(phase === 'connected' || phase === 'held');
    const peer = await current();
    const txReceivedBytes = peer.bytesrecv_per_msg.tx ?? 0;
    const txSentBytes = peer.bytessent_per_msg.tx ?? 0;
    assert.deepEqual([txReceivedBytes, txSentBytes], miner ? [wireBytes, 0] : [0, wireBytes]);
    phase = 'transferred';
    return { txReceivedBytes, txSentBytes, samePeer: true, delivery: 'unknown' };
  }

  async function detached() {
    assert.ok(phase === 'transferred' || phase === 'held');
    assert.deepEqual(await rpc('getpeerinfo'), []);
    const { connections, networkactive } = await rpc('getnetworkinfo');
    assert.deepEqual([connections, networkactive], [0, miner]);
    if (phase === 'held' && miner) {
      assert.deepEqual(await pool(rpc, spend, true), { sequence: 1, txid: null, signedDigest: null });
    }
    phase = phase === 'held' ? 'dropped' : 'detached';
    return { delivery: 'unknown' };
  }

  async function fresh() {
    const first = await link(rpc, miner);
    // Neither daemon restarts during this cut. Core assigns increasing IDs.
    assert.ok(Number.isSafeInteger(first.id) && first.id > id);
    noTransfer(first);
    return first;
  }

  async function replace() {
    assert.equal(phase, 'dropped');
    const first = await fresh();
    phase = 'replaced';
    return pinnedLink(rpc, spend, miner, first, true);
  }

  async function retained(peer) {
    const payment = await pool(rpc, spend);
    assert.equal(payment.sequence, 2);
    const last = await link(rpc, miner);
    assert.equal(last.id, peer.id);
    noTransfer(last);
    return { ...payment, txReceivedBytes: 0, txSentBytes: 0, delivery: miner ? 'received' : 'unknown' };
  }

  async function unsent() {
    assert.ok(!miner && replaced && phase === 'connected');
    const peer = await current();
    noTransfer(peer);
    return retained(peer);
  }

  // A send can race the miner's empty read. The same link may advance
  // from zero to one transaction while we check the original signed bytes.
  async function retryTraffic() {
    assert.ok(!miner && replaced && phase === 'connected');
    async function sent() {
      const peer = await current();
      assert.equal(peer.bytesrecv_per_msg.tx ?? 0, 0);
      const bytes = peer.bytessent_per_msg.tx ?? 0;
      assert.ok(bytes === 0 || bytes === wireBytes);
      return bytes;
    }
    const before = await sent();
    assert.equal((await pool(rpc, spend)).sequence, 2);
    const after = await sent();
    assert.ok(after >= before);
    return after;
  }

  async function recover() {
    assert.equal(phase, 'detached');
    const proof = await retained(await fresh());
    phase = 'verified';
    return { ...proof, peerChanged: true };
  }

  return {
    id, replaced, held, traffic, detached, recover, replace, unsent, retryTraffic,
    get dropped() { return phase === 'dropped'; },
  };
}

// Pin the original peer before the observation window starts. Replacing
// that peer is only legal in the explicitly disconnected branch.
export async function monitorRelay(rpc, spend, previous) {
  const connection = previous ? await previous.replace() : await trackReturnLink(rpc, spend, true);
  const { id } = connection;
  async function sample(allowEmpty) {
    const receipt = await relayReceipt(rpc, spend, true, allowEmpty, id);
    assert.equal((await link(rpc, true)).id, id);
    return receipt;
  }

  async function observe() {
    const start = performance.now();
    let elapsedMs = 0;
    do {
      await delay(Math.min(1000, windowMs - elapsedMs));
      assert.equal((await link(rpc, true)).id, id);
      elapsedMs = Math.floor(performance.now() - start);
    } while (elapsedMs < windowMs);
    const receipt = await sample(true);
    return { ...receipt, windowMs, elapsedMs, automatic: receipt.txid !== null };
  }

  async function recheck() {
    const receipt = await sample(true);
    return { ...receipt, samePeer: true, retrySuppressed: receipt.txid !== null };
  }

  async function pendingReceipt() {
    const receipt = await sample(true);
    assert.equal(receipt.txid, null);
    await connection.held();
    return { ...receipt, samePeer: true, delivery: 'unknown' };
  }

  return { observe, recheck, pendingReceipt, received: () => sample(false), connection };
}

// The deliberate release and the normal retry share a single use. Count
// actual send RPCs, including an ambiguous failure after dispatch.
export function returnSender(rpc, name, payment) {
  const spend = Object.freeze({ ...payment });
  const { txid, signedDigest, amountSats, feeSats, vsize } = spend;
  const identity = { txid, signedDigest, previewOnly: true };
  let announcement = 'none', sendCalls = 0;
  let replyWithheld = false, replacementUsed = false;
  let dispatchDeferred = false;
  let racingLink;

  async function preview(client) {
    const original = await pool(rpc, spend);
    assert.equal(original.sequence, 2);
    const quote = await reannounce(client, name, txid);
    assert.deepEqual(quote, { txid, announced: false, amountSats, feeSats, vsize, peers: 1 });
    return { original, quote };
  }

  async function request(kind, { withholdReply = false } = {}) {
    assert.ok(kind === 'release' || kind === 'retry');
    assert.ok(typeof withholdReply === 'boolean' && (!withholdReply || kind === 'retry'));
    assert.equal(announcement, 'none');
    announcement = kind;
    await submit(withholdReply);
    replyWithheld = withholdReply;
    const reason = kind === 'release' ? { controlledRelease: true } : { explicitRetry: true };
    const outcome = replyWithheld ? { replyWithheld, delivery: 'unknown', sendCalls } : {};
    return { ...identity, ...reason, ...outcome };
  }

  // Lab fault: reserve the first retry, not a packet from the old stream.
  // Only its identity survives the cut. Recheck the wallet before dispatch.
  async function defer() {
    assert.equal(announcement, 'none');
    announcement = 'retry';
    await preview(rpc);
    dispatchDeferred = true;
    return { ...identity, explicitRetry: true, dispatchDeferred, sendCalls, delivery: 'unknown' };
  }

  async function release(connection, { race = false } = {}) {
    assert.equal(typeof race, 'boolean');
    assert.ok(dispatchDeferred && connection?.replaced === true);
    assert.equal(sendCalls, 0);
    dispatchDeferred = false;
    replacementUsed = true;
    await submit(true, connection);
    replyWithheld = true;
    // Only the post-check fault allows entering the fallback guard after
    // release. That guard must see traffic and can never authorize a send.
    if (race) {
      racingLink = connection;
      replacementUsed = false;
    }
    return { ...identity, explicitRetry: true, samePeer: true, replyWithheld, sendCalls, delivery: 'unknown' };
  }

  // The controller requests this only after checking the new miner link.
  // Consume the separate opt-in before any asynchronous work, even on error.
  async function reissue(connection, confirm = false) {
    assert.ok(confirm === true && replyWithheld && !replacementUsed && connection?.replaced === true);
    if (racingLink) assert.equal(connection, racingLink);
    assert.equal(sendCalls, 1);
    replacementUsed = true;
    const guard = await submit(false, connection);
    return { ...identity, explicitRetry: true, samePeer: true, sendCalls, delivery: 'unknown', ...guard };
  }

  async function submit(withholdReply, connection) {
    const previous = sendCalls;

    // The real daemon must acknowledge the expected transaction. Only this
    // private fault reaches the uncertainty path. RPC failures still abort.
    const lostReply = new Error('Test adapter withheld the local send reply');
    const inFlight = new Error('Transaction already sent on the replacement link');
    const counted = async (method, ...args) => {
      if (method !== 'sendrawtransaction') return rpc(method, ...args);
      assert.equal(sendCalls, previous);
      assert.equal(createHash('sha256').update(Buffer.from(args[0], 'hex')).digest('hex'), signedDigest);
      if (previous === 1) {
        const bytes = await connection.retryTraffic();
        if (bytes === wireBytes) throw inFlight;
        assert.equal(bytes, 0);
        assert.ok(!racingLink, 'Expected the delayed transfer before fallback');
      } else if (connection) {
        await connection.unsent();
      }
      sendCalls++;
      const result = await rpc(method, ...args);
      if (!withholdReply) return result;
      assert.equal(result, txid);
      throw lostReply;
    };
    counted.wallet = walletName => rpc.wallet(walletName);

    const { original, quote } = await preview(counted);
    assert.equal(sendCalls, previous);
    try {
      const sent = await reannounce(counted, name, txid, { confirm: true });
      assert.deepEqual(sent, { ...quote, announced: true });
    } catch (error) {
      if (error === inFlight) {
        assert.equal(sendCalls, previous);
        assert.deepEqual(await pool(rpc, spend), original);
        return { retrySuppressed: true, sequence: original.sequence, txReceivedBytes: 0, txSentBytes: wireBytes };
      }
      if (error !== lostReply) throw error;
    }
    assert.equal(sendCalls, previous + 1);
    assert.deepEqual(await pool(rpc, spend), original);
  }

  function counters() {
    return { announcement, sendCalls, ...(replyWithheld && { replyWithheld }),
      ...(dispatchDeferred && { dispatchDeferred }) };
  }

  return { request, defer, release, reissue, counters };
}
