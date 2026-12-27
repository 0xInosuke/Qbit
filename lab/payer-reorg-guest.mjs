// A starts on the original branch, misses the reorganization and returns
// with its own disk. B and C run the existing partition guest unchanged.
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';
import { loadLink } from '../link.mjs';
import { interruptForRecovery } from './interrupt-recovery.mjs';
import { reorgFailure, runRecovery } from './reorg-recovery.mjs';
import { observePayer } from './payer-index.mjs';
import { openPayerView } from './payer-view.mjs';

const vm = process.argv.length === 2;
const id = vm ? hostname().at(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : undefined;
const binary = vm ? '/bin/qbitd' : resolve(process.argv[3] ?? '.');
const dir = vm ? '/data' : resolve(process.argv[4] ?? '.');
const cookie = join(dir, 'regtest', '.cookie');
const dump = join(dir, 'regtest', 'mempool.dat');
const peers = [vm ? 4712 : Number(process.argv[5])];
const sats = value => Math.round(value * 100_000_000);
const amount = sats(7);
const fee = 2910;
const change = sats(50) - amount - fee;
const emit = (event, data) => console.log('QBIT ' + JSON.stringify({ id, boot, event, ...data }));
let node, wire, child, payment, previousTip, common, rollback, emptySequence;
let stage = 'startup';

async function launch() {
  const port = vm ? 4711 : await freePort(peers);
  const spawned = tracingChannel('child_process.spawn').end;
  const children = [];
  const observe = event => children.push(event.process);
  spawned.subscribe(observe);
  try {
    node = await startP2P(binary, dir, { port, peers });
  } finally {
    spawned.unsubscribe(observe);
  }
  // Signal only the single expected child of the pinned private launcher.
  assert.equal(children.length, 1);
  [child] = children;
  assert.ok(child instanceof ChildProcess && child.spawnfile === binary);
  assert.deepEqual(child.spawnargs, [binary, '-regtest', '-noconf', '-nosettings', '-server',
    '-checkblockindex=0', '-acceptnonstdtxn=0', '-datadir=' + dir, '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1', '-rpcport=' + node.port, '-rpccookiefile=' + cookie,
    '-qbitport=' + port, '-qbitpeer=' + peers[0]]);
}

async function status() {
  const { rpc } = node;
  const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
  const { connections, networkactive } = await rpc('getnetworkinfo');
  return { height, tip, chainwork, pending: (await rpc('getrawmempool')).length,
    connections, networkactive, channels: wire?.snapshot().active };
}

async function peer() {
  return waitFor('single authenticated path', async () => {
    const rows = await node.rpc('getpeerinfo');
    const [p] = rows;
    if (rows.length !== 1 || !p.version || !p.relaytxes || p.minfeefilter > 0.00002 ||
        (wire && wire.snapshot().active.length !== 1)) return false;
    assert.equal(p.inbound, false);
    for (const endpoint of [p.addr, p.addrbind]) assert.match(endpoint, /^127\.0\.0\.1:[0-9]+$/);
    return p;
  });
}

async function ledgerAt(tip) {
  const { rpc } = node;
  assert.equal(await rpc('verifychain', 4, 0), true);
  const ledger = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.equal(ledger.bestblock, tip);
  return { verified: true, utxoHash: ledger.hash_serialized_3 };
}

async function isolated() {
  const network = await node.rpc('getnetworkinfo');
  assert.equal(network.networkactive, false);
  assert.equal(network.connections, 0);
  assert.deepEqual(await node.rpc('getpeerinfo'), []);
  if (wire) assert.deepEqual(wire.snapshot().active, []);
}

async function inspect(confirmed, { offline = false } = {}) {
  const { rpc } = node;
  const { txid, address } = payment;
  await rpc('syncwithvalidationinterfacequeue');
  const tip = await rpc('getbestblockhash');
  assert.deepEqual(await rpc('getrawmempool'), confirmed ? [] : [txid]);
  const tx = await rpc('getrawtransaction', txid, true, ...(confirmed ? [tip] : []));
  const signedDigest = createHash('sha256').update(Buffer.from(tx.hex, 'hex')).digest('hex');
  payment.digest ??= signedDigest;
  assert.equal(signedDigest, payment.digest);
  assert.equal(tx.txid, txid);
  assert.equal(tx.vin.length, 1);
  assert.deepEqual(tx.vin[0].txinwitness.map(item => item.length / 2), [3309, 1952]);
  const { txid: input, vout } = tx.vin[0];
  assert.equal(vout, 0);
  assert.equal(await rpc('gettxout', input, 0, true), null);
  assert.equal((await rpc('gettxout', input, 0, false))?.value ?? null, confirmed ? null : 50);
  assert.deepEqual(tx.vout.map(o => sats(o.value)), [amount, change]);
  assert.equal(tx.vout[0].scriptPubKey.address, address);
  for (const output of tx.vout) {
    const coin = await rpc('gettxout', txid, output.n, true);
    assert.deepEqual([coin.value, coin.confirmations], [output.value, Number(confirmed)]);
    if (!confirmed) assert.equal(await rpc('gettxout', txid, output.n, false), null);
  }

  const wallet = rpc.wallet('payer');
  const record = await wallet('gettransaction', txid);
  assert.ok(record.hex === tx.hex);
  assert.equal(record.lastprocessedblock.hash, tip);
  assert.deepEqual(record.walletconflicts, []);
  assert.deepEqual([record.confirmations, sats(record.amount), sats(record.fee)], [Number(confirmed), -amount, -fee]);
  const funds = await wallet('getqbitbalance');
  const balance = { locked: funds.wallet_locked, spendableSats: sats(funds.spendable),
    pendingSats: sats(funds.unconfirmed), reserve: funds.reserve };
  assert.deepEqual(balance, { locked: true, spendableSats: confirmed ? change : 0,
    pendingSats: confirmed ? 0 : change, reserve: 14 });
  const result = { txid, input, signedDigest, balance };
  if (offline) {
    await isolated();
  } else {
    const p = await peer();
    result.txSentBytes = p.bytessent_per_msg.tx ?? 0;
    result.txReceivedBytes = p.bytesrecv_per_msg.tx ?? 0;
  }
  if (!confirmed) {
    assert.equal(record.blockhash, undefined);
    assert.equal(record.blockheight, undefined);
    return result;
  }

  assert.equal(record.blockhash, tip);
  assert.deepEqual((await rpc('getblock', tip)).tx.slice(1), [txid]);
  return { ...result, walletBlock: record.blockhash, ...await ledgerAt(tip) };
}

function absent(path) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
}

function preflight() {
  assert.equal(child.signalCode, 'SIGKILL');
  absent(dump);
  absent(cookie);
}

async function killForTest() {
  const closed = once(child, 'close');
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  node = undefined;
}

async function killDaemon() {
  await interruptForRecovery({ killForTest }, dir);
  preflight();
  if (wire) await waitFor('closed payer channel', () => !wire.snapshot().active.length);
  return { signal: child.signalCode, noDump: true, cookieCleared: true };
}

async function crash() {
  const before = await inspect(true);
  assert.equal(before.walletBlock, previousTip);
  return { lastTip: previousTip, utxoHash: before.utxoHash, ...await killDaemon() };
}

async function crashPending() {
  const pending = await inspect(false);
  const { txids, mempool_sequence: sequence } = await node.rpc('getrawmempool', false, true);
  assert.deepEqual(txids, [payment.txid]);
  assert.equal(sequence, rollback.sequence);
  const ledger = await ledgerAt(rollback.tip);
  assert.equal(ledger.utxoHash, rollback.utxoHash);
  return { ...pending, ...ledger, lastTip: rollback.tip, sequence, ...await killDaemon() };
}

async function restart(step) {
  await step('preflight', preflight);
  await step('startup', launch);
  return node.rpc;
}

async function isolate() {
  const { rpc } = node;
  assert.equal(await rpc('setnetworkactive', false), false);
  await waitFor('offline payer with loaded pool', async () =>
    (await rpc('getmempoolinfo')).loaded && !(await rpc('getpeerinfo')).length &&
    !wire?.snapshot().active.length);
  await rpc('syncwithvalidationinterfacequeue');
  await isolated();
}

// Shut off the network and drain validation callbacks before observing the
// second restart. The wallet must stay unloaded until the next command.
async function coldStart(step) {
  const rpc = await restart(step);
  await step('isolation', isolate);
  emptySequence = await step('pool', async () => {
    assert.deepEqual(await rpc('listwallets'), []);
    absent(dump);
    const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
    assert.deepEqual(txids, []);
    assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
    return sequence;
  });
  await step('inputs', async () => {
    for (const includePool of [false, true]) {
      const input = await rpc('gettxout', rollback.input, 0, includePool);
      assert.equal(input.bestblock, rollback.tip);
      assert.equal(input.value, 50);
      for (const index of [0, 1]) {
        assert.equal(await rpc('gettxout', payment.txid, index, includePool), null);
      }
    }
  });
  const ledger = await step('ledger', async () => {
    const snapshot = await ledgerAt(rollback.tip);
    assert.equal(snapshot.utxoHash, rollback.utxoHash);
    return snapshot;
  });
  return { ...ledger, sequence: emptySequence, noDump: true, wallets: 0, inputUnspent: true };
}

async function loadPayer() {
  assert.equal((await node.rpc('loadwallet', 'payer')).name, 'payer');
}

async function restorePool(step) {
  await step('isolation', isolated);
  await step('pool', async () => {
    assert.deepEqual(await node.rpc('listwallets'), []);
    assert.deepEqual(await node.rpc('getrawmempool', false, true), {
      txids: [], mempool_sequence: emptySequence,
    });
  });
  await step('wallet-load', loadPayer);
  return step('accounting', offlinePayment);
}

async function offlinePayment() {
  const { rpc } = node;
  await isolated();
  await rpc('syncwithvalidationinterfacequeue');
  const pending = await inspect(false, { offline: true });
  const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
  assert.deepEqual(txids, [payment.txid]);
  assert.equal(sequence, emptySequence + 1);
  const ledger = await ledgerAt(rollback.tip);
  assert.equal(ledger.utxoHash, rollback.utxoHash);
  await isolated();
  return { ...pending, ...ledger, sequence };
}

function receivedBlockBytes(peer) {
  const bytes = (peer.bytesrecv_per_msg.block ?? 0) + (peer.bytesrecv_per_msg.cmpctblock ?? 0);
  assert.ok(bytes > 0);
  return bytes;
}

async function reconnect() {
  assert.equal(await node.rpc('setnetworkactive', true), true);
  return peer();
}

// B has already mined the payment. Only the reconnected peer can supply
// the block. Do not wait for a pending observation after enabling networking.
async function catchUp(step) {
  const { rpc } = node;
  await step('isolation', isolated);
  const connection = await step('connection', reconnect);
  await step('download', async () => {
    await waitFor('confirmation mined during isolation', async () => await rpc('getblockcount') === 104);
    assert.equal(await rpc('getblockhash', 103), rollback.tip);
    const current = await peer();
    assert.equal(current.id, connection.id);
    receivedBlockBytes(current);
  });
  const confirmed = await step('accounting', async () => {
    const result = await inspect(true);
    assert.equal(result.txSentBytes, 0);
    assert.equal(result.txReceivedBytes, 0);
    return result;
  });
  const pool = await step('pool', async () => {
    const { txids, mempool_sequence: sequence } = await rpc('getrawmempool', false, true);
    assert.deepEqual(txids, []);
    assert.equal(sequence, emptySequence + 2);
    const current = await peer();
    assert.equal(current.id, connection.id);
    return { sequence, blockBytes: receivedBlockBytes(current) };
  });
  return { ...confirmed, ...pool };
}

async function rejoin(step) {
  await step('connection', reconnect);
  const pending = await step('accounting', () => inspect(false));
  const sequence = await step('pool', async () => {
    const pool = await node.rpc('getrawmempool', false, true);
    assert.deepEqual(pool.txids, [payment.txid]);
    assert.equal(pool.mempool_sequence, emptySequence + 1);
    return pool.mempool_sequence;
  });
  const ledger = await step('ledger', () => ledgerAt(rollback.tip));
  return { ...pending, sequence, ...ledger };
}

async function replacementBranch(rpc, pending, p) {
  const tip = await rpc('getbestblockhash');
  assert.equal(await rpc('getblockhash', 101), common);
  const orphan = await rpc('getblock', previousTip);
  assert.equal(orphan.confirmations, -1);
  assert.equal(orphan.previousblockhash, common);
  assert.deepEqual(orphan.tx.slice(1), [payment.txid]);
  const replacedBy = await rpc('getblockhash', 102);
  assert.notEqual(replacedBy, previousTip);
  for (const height of [102, 103]) {
    const block = await rpc('getblock', await rpc('getblockhash', height));
    assert.equal(block.tx.length, 1);
  }
  // Compare the disconnected block with the local pool before the wallet
  // has any opportunity to restore or broadcast its own transaction.
  if (pending) {
    assert.equal(p.bytessent_per_msg.tx ?? 0, 0);
    assert.equal(p.bytesrecv_per_msg.tx ?? 0, 0);
    const raw = await rpc('getrawtransaction', payment.txid);
    assert.ok(raw === await rpc('getrawtransaction', payment.txid, false, previousTip));
    assert.equal(createHash('sha256').update(Buffer.from(raw, 'hex')).digest('hex'), payment.digest);
  }
  return { tip, previousTip, replacedBy, oldDepth: orphan.confirmations };
}

async function reconcile(pending, tip, pool, connection) {
  const { rpc } = node;
  const result = await inspect(!pending);
  assert.equal(result.txSentBytes, 0);
  assert.equal(result.txReceivedBytes, 0);
  if (pending) {
    const record = await rpc.wallet('payer')('gettransaction', payment.txid);
    assert.equal(record.confirmations, 0);
    assert.deepEqual(record.mempoolconflicts, []);
    const afterLoad = await rpc('getrawmempool', false, true);
    assert.deepEqual(afterLoad, pool);
    assert.equal((await peer()).id, connection.id);
    Object.assign(result, await ledgerAt(tip), {
      poolBeforeLoad: true, walletConfirmations: record.confirmations,
      sequenceBeforeLoad: pool.mempool_sequence, sequenceAfterLoad: afterLoad.mempool_sequence,
    });
    rollback = { tip, sequence: afterLoad.mempool_sequence, input: result.input, utxoHash: result.utxoHash };
  }
  return result;
}

async function resume(step, pending) {
  const rpc = await restart(step);
  await step('download', async () => {
    const height = pending ? 103 : 104;
    await waitFor('replacement branch', async () =>
      await rpc('getblockcount') === height && (await rpc('getmempoolinfo')).loaded);
    await rpc('syncwithvalidationinterfacequeue');
  });
  const connection = await step('connection', async () => {
    const current = await peer();
    return { ...current, blockBytes: receivedBlockBytes(current) };
  });
  const pool = await step('pool', async () => {
    assert.deepEqual(await rpc('listwallets'), []);
    const snapshot = await rpc('getrawmempool', false, true);
    assert.deepEqual(snapshot.txids, pending ? [payment.txid] : []);
    return snapshot;
  });
  const { tip, ...branch } = await step('branch', () => replacementBranch(rpc, pending, connection));
  await step('wallet-load', loadPayer);
  const result = await step('accounting', () => reconcile(pending, tip, pool, connection));
  return { ...result, ...branch, blockBytes: connection.blockBytes, loadedAfterSync: true };
}

const recoveries = new Map([
  ['resume', step => resume(step, false)],
  ['resume-pending', step => resume(step, true)],
  ['resume-twice', step => resume(step, true)],
  ['cold-start', coldStart],
  ['restore-pool', restorePool],
  ['catch-up', catchUp],
  ['rejoin', rejoin],
]);

function runtime(link) {
  return { kernel: release(), node: process.version, core: node.version, ip: link?.host,
    peers: link?.remotes, offline: vm ? !(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1) : undefined,
    endpoint: vm ? undefined : node.p2pPort };
}

async function halt() {
  const final = await status();
  assert.equal(await node.shutdown(), 0);
  node = undefined;
  await wire?.close();
  wire = undefined;
  emit('halt', { ...final, daemonStopped: true });
}

// Reconstruct all payment state from A's own obsolete block and encrypted
// wallet. The previous worker and its index have already exited.
async function readDisk() {
  const { rpc } = node;
  await isolate();
  absent(dump);
  assert.deepEqual(await rpc('listwallets'), []);
  assert.deepEqual(await rpc('getrawmempool'), []);
  const block = await rpc('getblock', await rpc('getbestblockhash'), 2);
  assert.equal(block.height, 102);
  assert.equal(block.tx.length, 2);
  previousTip = block.hash;
  common = block.previousblockhash;
  const tx = block.tx[1];
  payment = { txid: tx.txid, address: tx.vout[0].scriptPubKey.address };
  await loadPayer();
  const debit = await inspect(true, { offline: true });
  return { ...debit, ...await status(), noDump: true, walletsBeforeLoad: 0 };
}

async function poolSequence(expected) {
  const { txids, mempool_sequence: sequence } = await node.rpc('getrawmempool', false, true);
  assert.deepEqual(txids, expected);
  assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
  return sequence;
}

// A fresh worker starts with no in-memory payment state or peer counters. Sample the
// same connection before and after B mines, and reject any tx message.
async function checkPeer(connection) {
  const current = await peer();
  assert.equal(current.id, connection.id);
  assert.equal(current.bytessent_per_msg.tx ?? 0, 0);
  assert.equal(current.bytesrecv_per_msg.tx ?? 0, 0);
  return current;
}

async function resync(gate, pending) {
  await isolated();
  const sequenceBefore = await poolSequence([]);
  gate.open();
  const connection = await reconnect();
  const { rpc } = node;
  const height = pending ? 103 : 104;
  await waitFor('replacement chain after boot', async () => await rpc('getblockcount') === height);
  await rpc('syncwithvalidationinterfacequeue');
  const branch = await replacementBranch(rpc, pending, connection);
  const paymentState = await inspect(!pending);
  const current = await checkPeer(connection);
  const state = { ...branch, ...paymentState, ...await status(), commonAncestor: common,
    blockBytes: receivedBlockBytes(current) };
  if (!pending) {
    state.parent = await rpc('getblockhash', 103);
    return { state };
  }

  const record = await rpc.wallet('payer')('gettransaction', payment.txid);
  assert.equal(record.confirmations, 0);
  assert.deepEqual(record.mempoolconflicts, []);
  const sequence = await poolSequence([payment.txid]);
  assert.equal(sequence, sequenceBefore + 1);
  const ledger = await ledgerAt(branch.tip);
  return { connection, state: { ...state, ...ledger, sequenceBefore, sequence,
    walletConfirmations: record.confirmations } };
}

async function confirmAfterReboot({ state, connection }) {
  const { rpc } = node;
  await waitFor('settlement after cold return', async () => await rpc('getblockcount') === 104);
  const confirmed = await inspect(true);
  const parent = await rpc('getblockhash', 103);
  assert.equal(parent, state.tip);
  const sequence = await poolSequence([]);
  assert.equal(sequence, state.sequence + 1);
  await checkPeer(connection);
  return { ...confirmed, ...await status(), parent, sequence };
}

async function runRestored(gate, link) {
  stage = 'disk';
  const before = await readDisk();
  const viewer = await openPayerView(dir, node.port);
  try {
    await followBranch(gate, link, before, viewer);
  } finally {
    await viewer.close();
  }
}

async function followBranch(gate, link, before, viewer) {
  const observe = observePayer(node.rpc);
  async function compare(event, state) {
    const index = await observe(event, state, payment);
    return { ...state, index, view: await viewer.observe(index) };
  }

  const disk = await compare('audit 102', before);
  await isolated();
  emit('ready', { ...runtime(link), ...disk });

  let pending;
  stage = 'resync';
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    if (stage === 'resync' && command === 'resync-pending') stage = command;
    assert.equal(command, stage);
    if (stage === 'halt') return halt();
    if (stage === 'resync-pending') {
      pending = await resync(gate, true);
      emit(command, await compare('resume-pending', pending.state));
      stage = 'audit 104';
      continue;
    }
    const after = pending ? await confirmAfterReboot(pending) : (await resync(gate, false)).state;
    assert.deepEqual(after.balance, before.balance);
    emit(command, await compare('audit 104', after));
    stage = 'halt';
  }
  throw new Error('Incomplete disk recovery');
}

async function run(exitOnResume, gate) {
  if (gate) {
    absent(cookie);
    absent(dump);
    peers[0] = gate.port;
  }
  const link = vm ? loadLink('/link') : null;
  if (vm) wire = await startWireLink('/link', '10.17.17.2');
  await launch();
  if (gate) return runRestored(gate, link);
  const { rpc } = node;
  let key = randomBytes(32).toString('hex');
  await rpc('createwallet', 'payer', false, true, key);
  const wallet = rpc.wallet('payer');
  async function unlocked(method, ...params) {
    await wallet('walletpassphrase', key, 60);
    try { return await wallet(method, ...params); }
    finally { await wallet('walletlock'); }
  }
  const address = await unlocked('getnewqbitaddress');
  const observe = observePayer((...args) => node.rpc(...args));
  emit('ready', { ...runtime(link), ...await status() });

  // Only the public destination can vary. The host sends no block hashes,
  // transactions, private keys or wallet files to the payer.
  const script = ['fund', 'connected', 'pay', 'pending', 'audit 102', 'crash', 'resume', 'halt'];
  for await (const event of createInterface({ input: process.stdin, terminal: false })) {
    stage = script.shift();
    if (stage === 'resume' && ['resume-pending', 'resume-twice'].includes(event)) {
      stage = event;
      script.unshift('audit 104');
      if (stage === 'resume-twice') script.unshift('crash-pending', 'cold-start', 'restore-pool', 'rejoin');
    }
    if (stage === 'rejoin' && event === 'still-pending') {
      stage = event;
      script.unshift('catch-up');
    }
    if (stage === 'pay') assert.match(event, /^pay qbcrt1z[ac-hj-np-z02-9]{58}$/);
    else assert.equal(event, stage);
    if (exitOnResume && stage === 'resume-pending') {
      preflight();
      emit('exit-barrier', { command: stage, noDump: true, cookieCleared: true });
      return;
    }
    const recover = recoveries.get(stage);
    if (recover) {
      emit(event, await runRecovery(recover, status, state => observe(event, state, payment)));
      continue;
    }
    let result = {};
    switch (stage) {
      case 'fund': {
        const other = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
        await rpc('generatetoaddress', 1, address);
        await rpc('generatetoaddress', 100, other.address);
        common = await rpc('getbestblockhash');
        break;
      }
      case 'connected': await peer(); break;
      case 'pay': {
        const recipient = event.slice(4);
        const sent = await unlocked('sendqbit', recipient, 7, 2);
        key = undefined;
        assert.deepEqual([sent.sent, sent.inputs, sats(sent.fee), sent.vsize], [true, 1, fee, 1455]);
        payment = { txid: sent.txid, address: recipient };
        result = { ...await inspect(false), amountSats: amount, feeSats: fee, vsize: sent.vsize };
        break;
      }
      case 'pending': result = await inspect(false); break;
      case 'audit 102':
      case 'audit 104': {
        const height = stage === 'audit 102' ? 102 : 104;
        await waitFor(stage, async () => await node.rpc('getblockcount') === height);
        result = await inspect(true);
        if (height === 102) previousTip = result.walletBlock;
        else assert.notEqual(result.walletBlock, previousTip);
        break;
      }
      case 'crash': emit(event, await crash()); continue;
      case 'crash-pending': emit(event, await crashPending()); continue;
      case 'still-pending': result = await offlinePayment(); break;
      case 'halt': return halt();
      default: throw new Error('Unexpected command');
    }
    const state = { ...result, ...await status() };
    const index = await observe(event, state, payment);
    emit(event, { ...state, index });
  }
  throw new Error('Incomplete payer exercise');
}

export async function runGuest({ exitOnResume = false, diskGate } = {}) {
  if (id !== 'A') {
    assert.ok(id === 'B' || id === 'C');
    await import('./partition-guest.mjs');
    return;
  }
  let gate;
  try {
    gate = await diskGate?.(dir, vm, peers[0]);
    await run(exitOnResume, gate);
  } catch (error) {
    const interrupted = stage === 'crash' || stage === 'crash-pending';
    emit('error', { stage, ...(interrupted && { phase: 'interruption' }), ...reorgFailure(error) });
    process.exitCode = 1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    await gate?.close?.();
    process.stdin.destroy();
  }
}

if (import.meta.main) await runGuest();
