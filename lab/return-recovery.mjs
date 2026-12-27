// Recovery is restricted to C's own disposable regtest child. The controller
// supplies neither a process ID nor a transaction or wallet file.
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startP2P, waitFor } from '../core/p2p-node.mjs';
import { interruptForRecovery } from './interrupt-recovery.mjs';

function absent(dir, file) {
  assert.equal(lstatSync(join(dir, 'regtest', file), { throwIfNoEntry: false }), undefined);
}

export async function startSender(binary, dir, options) {
  const spawned = tracingChannel('child_process.spawn').end;
  const children = [];
  const capture = event => children.push(event.process);
  let node;
  spawned.subscribe(capture);
  try {
    node = await startP2P(binary, dir, options);
  } finally {
    spawned.unsubscribe(capture);
  }

  // Check the child handle and exact launch profile again at the point
  // of interruption. A tracing mismatch must never signal another process.
  async function killForTest() {
    assert.equal(children.length, 1);
    const [child] = children;
    const file = resolve(binary);
    assert.ok(child instanceof ChildProcess && child.spawnfile === file);
    assert.deepEqual(child.spawnargs, [file, '-regtest', '-noconf', '-nosettings', '-server',
      '-checkblockindex=0', '-acceptnonstdtxn=0', '-datadir=' + dir, '-rpcbind=127.0.0.1',
      '-rpcallowip=127.0.0.1', '-rpcport=' + node.port, '-rpccookiefile=' + join(dir, 'regtest', '.cookie'),
      '-qbitport=' + options.port, '-qbitpeer=' + options.peers[0]]);
    assert.ok(!child.killed && child.exitCode === null && child.signalCode === null);
    const closed = once(child, 'close');
    assert.ok(child.kill('SIGKILL'));
    assert.deepEqual(await closed, [null, 'SIGKILL']);
  }

  async function interrupt(rollback) {
    const { rpc } = node;
    const { tip, spend: { txid, signedDigest }, utxoHash } = rollback;
    assert.equal(await rpc('getbestblockhash'), tip);
    const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
    assert.deepEqual(txids, [txid]);
    assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
    await interruptForRecovery({ killForTest }, dir);
    absent(dir, '.cookie');
    absent(dir, 'mempool.dat');
    return { signal: 'SIGKILL', noDump: true, cookieCleared: true,
      lastTip: tip, utxoHash, txid, signedDigest, sequence };
  }
  return { ...node, interrupt };
}

async function isolated(rpc, gate, dir) {
  const net = await rpc('getnetworkinfo');
  assert.deepEqual([net.networkactive, net.connections, gate.forwarded], [false, 0, 0]);
  absent(dir, 'mempool.dat');
}

// The loopback gate blocks the only configured outbound link from the
// first instruction of the new daemon, including the RPC startup window.
export async function coldLedger(rpc, gate, dir, rollback) {
  assert.equal(await rpc('setnetworkactive', false), false);
  await waitFor('isolated empty pool', async () =>
    (await rpc('getmempoolinfo')).loaded && (await rpc('getpeerinfo')).length === 0);
  await rpc('syncwithvalidationinterfacequeue');
  await isolated(rpc, gate, dir);
  assert.deepEqual(await rpc('listwallets'), []);
  const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
  assert.deepEqual(txids, []);
  assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
  const { tip, credit, spend, utxoHash } = rollback;
  for (const includePool of [false, true]) {
    const coin = await rpc('gettxout', credit.txid, 0, includePool);
    assert.deepEqual([coin.bestblock, coin.confirmations, coin.value, coin.scriptPubKey.address],
      [tip, 3, 7, credit.address]);
    for (const vout of [0, 1]) assert.equal(await rpc('gettxout', spend.txid, vout, includePool), null);
  }
  assert.equal(await rpc('verifychain', 4, 0), true);
  const coins = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.deepEqual([coins.bestblock, coins.hash_serialized_3], [tip, utxoHash]);
  return { utxoHash, verified: true, sequence, noDump: true, inputUnspent: true,
    outputsAbsent: true, forwarded: gate.forwarded };
}

export async function loadSender(rpc, gate, dir, sequence, txid) {
  await isolated(rpc, gate, dir);
  assert.deepEqual(await rpc('listwallets'), []);
  assert.deepEqual(await rpc('getrawmempool', false, true), { txids: [], mempool_sequence: sequence });
  const loaded = await rpc('loadwallet', 'restored');
  assert.equal(loaded.name, 'restored');
  await rpc('syncwithvalidationinterfacequeue');
  assert.deepEqual(await rpc('getrawmempool', false, true), { txids: [txid], mempool_sequence: sequence + 1 });
  await isolated(rpc, gate, dir);
  return { sequence: sequence + 1, forwarded: gate.forwarded };
}
