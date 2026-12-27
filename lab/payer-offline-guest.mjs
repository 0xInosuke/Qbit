// Only the payer's Core process is interrupted. The guest keeps the same disk,
// TLS endpoint and public observations. B and C run the pinned partition lab.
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
import { recoveryFailure, resumePayer } from './payer-resume.mjs';

const vm = process.argv.length === 2;
const id = vm ? hostname().at(-1) : process.argv[2];
const boot = vm ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : undefined;
const emit = (event, data) => console.log('QBIT ' + JSON.stringify({ id, event, boot, ...data }));
const binary = vm ? '/bin/qbitd' : resolve(process.argv[3] ?? '.');
const dir = vm ? '/data' : resolve(process.argv[4] ?? '.');
const peers = [vm ? 4712 : Number(process.argv[5])];
const sats = value => Math.round(value * 1e8);
const amount = 700_000_000;
const fee = 2_910;
const change = 5_000_000_000 - amount - fee;
let node, child, wire, txid, signedDigest, input, payee;
let stage = 'startup';

async function start() {
  const port = vm ? 4711 : await freePort(peers);
  const spawned = tracingChannel('child_process.spawn').end;
  const children = [];
  const capture = event => children.push(event.process);
  spawned.subscribe(capture);
  try {
    node = await startP2P(binary, dir, { port, peers });
  } finally {
    spawned.unsubscribe(capture);
  }
  // Never signal a PID supplied by the controller, a file or a peer.
  assert.equal(children.length, 1);
  [child] = children;
  assert.ok(child instanceof ChildProcess && child.spawnfile === binary);
  assert.deepEqual(child.spawnargs, [binary, '-regtest', '-noconf', '-nosettings', '-server',
    '-checkblockindex=0', '-acceptnonstdtxn=0', '-datadir=' + dir, '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1', '-rpcport=' + node.port, '-rpccookiefile=' + join(dir, 'regtest', '.cookie'),
    '-qbitport=' + port, '-qbitpeer=' + peers[0]]);
  return node.rpc;
}

async function status() {
  const { rpc } = node;
  const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
  const { connections, networkactive } = await rpc('getnetworkinfo');
  return { height, tip, chainwork, connections, networkactive, channels: wire?.snapshot().active,
    pending: (await rpc('getrawmempool')).length };
}

async function connected() {
  return waitFor('isolated payer connection', async () => {
    const rows = await node.rpc('getpeerinfo');
    const [p] = rows;
    if (rows.length !== 1 || !p.version || !p.relaytxes || p.minfeefilter > 0.00002 ||
        (wire && wire.snapshot().active.length !== 1)) return false;
    assert.ok(!p.inbound);
    for (const endpoint of [p.addr, p.addrbind]) assert.match(endpoint, /^127\.0\.0\.1:[0-9]+$/);
    return p;
  });
}

async function inspect(confirmed) {
  const { rpc } = node;
  const wallet = rpc.wallet('payer');
  await rpc('syncwithvalidationinterfacequeue');
  const tip = await rpc('getbestblockhash');
  const pool = await rpc('getrawmempool');
  assert.deepEqual(pool, confirmed ? [] : [txid]);
  const tx = await rpc('getrawtransaction', txid, true, ...(confirmed ? [tip] : []));
  const digest = createHash('sha256').update(Buffer.from(tx.hex, 'hex')).digest('hex');
  signedDigest ??= digest;
  assert.equal(digest, signedDigest);
  assert.equal(tx.txid, txid);
  assert.equal(tx.vin.length, 1);
  assert.deepEqual(tx.vin[0].txinwitness.map(x => x.length / 2), [3309, 1952]);
  input ??= tx.vin[0].txid;
  assert.deepEqual([tx.vin[0].txid, tx.vin[0].vout], [input, 0]);
  assert.equal(await rpc('gettxout', input, 0, true), null);
  assert.deepEqual((await rpc('gettxout', input, 0, false))?.value ?? null, confirmed ? null : 50);
  assert.deepEqual(tx.vout.map(o => sats(o.value)), [amount, change]);
  assert.equal(tx.vout[0].scriptPubKey.address, payee);
  for (const out of tx.vout) {
    const coin = await rpc('gettxout', txid, out.n, true);
    assert.deepEqual([coin.value, coin.confirmations], [out.value, Number(confirmed)]);
  }
  const record = await wallet('gettransaction', txid);
  assert.ok(record.hex === tx.hex);
  assert.deepEqual(record.walletconflicts, []);
  assert.deepEqual([record.confirmations, sats(record.amount), sats(record.fee)], [Number(confirmed), -amount, -fee]);
  const funds = await wallet('getqbitbalance');
  const balance = { locked: funds.wallet_locked, spendableSats: sats(funds.spendable),
    pendingSats: sats(funds.unconfirmed), reserve: funds.reserve };
  assert.deepEqual(balance, { locked: true, spendableSats: confirmed ? change : 0,
    pendingSats: confirmed ? 0 : change, reserve: 14 });
  const peer = await connected();
  return { txid, input, signedDigest, balance, txSentBytes: peer.bytessent_per_msg.tx ?? 0,
    txReceivedBytes: peer.bytesrecv_per_msg.tx ?? 0 };
}

function preflight() {
  assert.equal(child.signalCode, 'SIGKILL');
  for (const name of ['mempool.dat', '.cookie']) {
    assert.equal(lstatSync(join(dir, 'regtest', name), { throwIfNoEntry: false }), undefined);
  }
}

async function killForTest() {
  const closed = once(child, 'close');
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  node = undefined;
}

async function crash() {
  const before = await status();
  assert.equal(before.pending, 1);
  const ledger = await node.rpc('gettxoutsetinfo', 'hash_serialized_3');
  assert.equal(ledger.bestblock, before.tip);
  await interruptForRecovery({ killForTest }, dir);
  preflight();
  if (wire) await waitFor('payer channel closure', () => !wire.snapshot().active.length);
  return { signal: child.signalCode, noDump: true, cookieCleared: true,
    lastTip: before.tip, utxoHash: ledger.hash_serialized_3 };
}

async function run() {
  const link = vm ? loadLink('/link') : null;
  if (vm) wire = await startWireLink('/link', '10.17.17.2');
  await start();
  const { rpc } = node;
  let key = randomBytes(32).toString('hex');
  await rpc('createwallet', 'payer', false, true, key);
  const wallet = rpc.wallet('payer');
  async function unlocked(method, ...args) {
    await wallet('walletpassphrase', key, 60);
    try { return await wallet(method, ...args); }
    finally { await wallet('walletlock'); }
  }
  const address = await unlocked('getnewqbitaddress');
  emit('ready', { kernel: release(), node: process.version, core: node.version, ip: link?.host,
    peers: link?.remotes, offline: vm ? !(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1) : undefined,
    endpoint: vm ? undefined : node.p2pPort, ...await status() });
  for await (const event of createInterface({ input: process.stdin, terminal: false })) {
    const [command, arg] = event.split(' ');
    stage = command;
    let result = {};
    switch (command) {
      case 'fund': {
        const other = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
        await rpc('generatetoaddress', 1, address);
        await rpc('generatetoaddress', 100, other.address);
        break;
      }
      case 'connected': await connected(); break;
      case 'pay': {
        assert.equal(txid, undefined);
        assert.match(arg, /^qbcrt1z[a-z0-9]{58}$/);
        payee = arg;
        const sent = await unlocked('sendqbit', payee, 7, 2);
        key = undefined;
        txid = sent.txid;
        assert.deepEqual([sent.sent, sent.inputs, sats(sent.fee), sent.vsize], [true, 1, fee, 1455]);
        result = { ...await inspect(false), amountSats: amount, feeSats: fee, vsize: sent.vsize };
        break;
      }
      case 'pending': result = await inspect(false); break;
      case 'crash': emit(event, await crash()); continue;
      case 'resume':
        emit(event, await resumePayer({ preflight, start, connected, inspect, status, txid }));
        continue;
      case 'halt': {
        const final = await status();
        assert.equal(await node.shutdown(), 0);
        node = undefined;
        await wire?.close();
        wire = undefined;
        emit(event, { ...final, daemonStopped: true });
        return;
      }
      default: stage = 'invalid-command'; throw new Error('Unexpected command');
    }
    emit(event, { ...result, ...await status() });
  }
  throw new Error('Incomplete payer exercise');
}

if (id === 'A') {
  try { await run(); }
  catch (error) {
    emit('error', { stage, ...recoveryFailure(error) });
    process.exitCode = 1;
  } finally {
    if (node) await node.shutdown();
    if (wire) await wire.close();
    process.stdin.destroy();
  }
} else {
  assert.ok(id === 'B' || id === 'C');
  await import('./partition-guest.mjs');
}
