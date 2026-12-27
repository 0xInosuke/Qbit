import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { trackReturnLink } from '../lab/return-relay.mjs';

const hex = '00ff';
const spend = {
  txid: 'ab'.repeat(32),
  signedDigest: createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex'),
};

// Each daemon has its own local connection IDs. Only the miner can turn
// its retained pool entry into confirmation that the payment arrived.
async function connection(miner = true) {
  const peer = {
    id: 3, inbound: miner, version: 70016, relaytxes: true,
    bytesrecv_per_msg: { tx: miner ? 5428 : 0 },
    bytessent_per_msg: { tx: miner ? 0 : 5428 },
  };
  const state = {
    peers: [peer], networkactive: true, sequence: 2, txids: [spend.txid], hex, reads: 0,
  };
  const monitor = await trackReturnLink(async method => {
    switch (method) {
      case 'getpeerinfo': return structuredClone(state.peers);
      case 'getnetworkinfo': return { connections: state.peers.length, networkactive: state.networkactive };
      case 'getrawmempool':
        state.reads++;
        return { txids: state.txids, mempool_sequence: state.sequence };
      case 'getrawtransaction':
        state.onRead?.();
        return state.hex;
      default: assert.fail(method);
    }
  }, spend, miner);

  async function replace() {
    const traffic = await monitor.traffic();
    assert.equal(traffic.delivery, 'unknown');
    assert.equal(state.reads, 0);
    state.peers = [];
    state.networkactive = miner;
    assert.deepEqual(await monitor.detached(), { delivery: 'unknown' });
    state.networkactive = true;
    state.peers = [{ ...peer, id: 5, bytesrecv_per_msg: {}, bytessent_per_msg: {} }];
  }
  return { monitor, state, replace };
}

test('the new link carries no payment bytes and only a fresh miner read establishes delivery', async () => {
  for (const miner of [true, false]) {
    const { monitor, state, replace } = await connection(miner);
    await replace();
    assert.deepEqual(await monitor.recover(), {
      ...spend, sequence: 2, txReceivedBytes: 0, txSentBytes: 0,
      peerChanged: true, delivery: miner ? 'received' : 'unknown',
    });
    assert.equal(state.reads, 1);
    await assert.rejects(monitor.recover(), assert.AssertionError);
  }
});

test('a cut requires traffic on the pinned socket and an observed gap with zero peers', async () => {
  const { monitor, state } = await connection();
  await assert.rejects(monitor.detached(), assert.AssertionError);
  state.peers[0].id++;
  await assert.rejects(monitor.traffic(), assert.AssertionError);
  state.peers[0].id--;
  await monitor.traffic();
  await assert.rejects(monitor.detached(), assert.AssertionError);
  await assert.rejects(monitor.recover(), assert.AssertionError);
  state.peers = [];
  state.networkactive = false;
  await assert.rejects(monitor.detached(), assert.AssertionError);
});

async function discard(miner) {
  const { monitor, state } = await connection(miner);
  await assert.rejects(monitor.held(), assert.AssertionError);
  const [peer] = state.peers;
  peer.bytesrecv_per_msg = {};
  peer.bytessent_per_msg = {};
  await monitor.held();
  await assert.rejects(monitor.replace(), assert.AssertionError);
  state.peers = [];
  state.networkactive = miner;
  if (miner) {
    await assert.rejects(monitor.detached(), assert.AssertionError);
    state.sequence = 1;
    state.txids = [];
  }
  await monitor.detached();
  state.networkactive = true;
  state.peers = [peer];
  await assert.rejects(monitor.recover(), assert.AssertionError);
  await assert.rejects(monitor.replace(), assert.AssertionError);
  peer.id++;
  return { monitor, state, peer };
}

test('a missing transaction needs a fresh, idle peer and the original locked payment', async () => {
  const { monitor, state, peer } = await discard(false);
  peer.bytessent_per_msg.tx = 1;
  await assert.rejects(monitor.replace(), assert.AssertionError);
  peer.bytessent_per_msg.tx = 0;
  const next = await monitor.replace();
  await assert.rejects(monitor.replace(), assert.AssertionError);
  assert.deepEqual(await next.unsent(), {
    ...spend, sequence: 2, txSentBytes: 0, txReceivedBytes: 0, delivery: 'unknown',
  });
  state.hex = '0001';
  await assert.rejects(next.unsent(), assert.AssertionError);
  state.hex = hex;
  state.onRead = () => peer.id++;
  await assert.rejects(next.unsent(), assert.AssertionError);
});

test('the miner cannot substitute a retained receipt or local send proof after a drop', async () => {
  const { monitor } = await discard(true);
  const next = await monitor.replace();
  await assert.rejects(next.unsent(), assert.AssertionError);
  await assert.rejects(next.recover(), assert.AssertionError);
  await assert.rejects(next.traffic(), assert.AssertionError);
});

test('reconciliation rejects changed signed bytes, pool churn and stale or replaced peers', async () => {
  for (const mutate of [
    s => { s.hex = '01ff'; },
    s => { s.txids = []; },
    s => { s.txids = ['ff'.repeat(32)]; },
    s => { s.sequence = 4; },
    s => { s.peers[0].id = 3; },
    s => { s.peers[0].bytesrecv_per_msg.tx = 5428; },
    s => { s.onRead = () => s.peers[0].id++; },
    s => { s.onRead = () => { s.peers[0].bytessent_per_msg.tx = 5428; }; },
  ]) {
    const { monitor, state, replace } = await connection();
    await replace();
    mutate(state);
    await assert.rejects(monitor.recover(), assert.AssertionError);
  }
});
