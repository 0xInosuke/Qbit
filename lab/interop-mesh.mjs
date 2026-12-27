// A submits both transactions. B relays and mines, C only observes and receives.
// No wallet files or RPC credentials leave the disposable regtest directories.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { freePort, startP2P, waitFor } from '../core/p2p-node.mjs';

const COIN = 100_000_000;
const CREDIT = 7 * COIN;
const RATE = 2;
const FEE = 10_000;
const PAYMENT = CREDIT - FEE;
const sats = value => Math.round(value * COIN);
const hash = /^[a-f0-9]{64}$/;

async function wallet({ rpc }) {
  const secret = randomBytes(32).toString('hex');
  await rpc('createwallet', 'interop', false, true, secret);
  const call = rpc.wallet('interop');
  async function unlock(method, ...args) {
    await call('walletpassphrase', secret, 60);
    try { return await call(method, ...args); }
    finally { await call('walletlock'); }
  }
  async function balance(spendable, pending) {
    await rpc('syncwithvalidationinterfacequeue');
    const state = await call('getqbitbalance');
    assert.equal(state.wallet_locked, true);
    assert.equal(sats(state.spendable), spendable);
    assert.equal(sats(state.unconfirmed), pending);
    return state;
  }
  const address = await unlock('getnewqbitaddress');
  assert.match(address, /^qbcrt1z/);
  return { address, unlock, balance };
}

async function atTip(nodes, tip) {
  assert.match(tip, hash);
  await waitFor('shared block', async () => {
    const states = await Promise.all(nodes.map(n => n.rpc('getblockchaininfo')));
    return states.every(s => !s.initialblockdownload && s.bestblockhash === tip);
  });
}

async function traffic(nodes) {
  const hub = nodes[1];
  const rows = await Promise.all(nodes.map(async node => {
    const inbound = node === hub;
    const peers = await waitFor('loopback relay', async () => {
      const list = await node.rpc('getpeerinfo');
      return list.length === (inbound ? 2 : 1) &&
        list.every(p => p.version > 0 && p.relaytxes && p.minfeefilter <= RATE * 1000 / COIN) && list;
    });
    for (const peer of peers) {
      assert.match(peer.addr, /^127\.0\.0\.1:\d+$/);
      assert.match(peer.addrbind, /^127\.0\.0\.1:\d+$/);
      assert.equal(peer.inbound, inbound);
      assert.equal(inbound ? peer.addrbind : peer.addr, '127.0.0.1:' + hub.p2pPort);
    }
    return peers;
  }));
  const bytes = field => rows.map(list => list.reduce((total, p) => total + (p[field].tx ?? 0), 0));
  return { counts: rows.map(p => p.length), sent: bytes('bytessent_per_msg'), received: bytes('bytesrecv_per_msg') };
}

async function relay(nodes, before, txid, raw, feeSats) {
  assert.match(txid, hash);
  for (const { rpc } of nodes) {
    const pool = await waitFor('transaction relay', async () => {
      const entries = await rpc('getrawmempool', true);
      return entries[txid] && entries;
    });
    assert.deepEqual(Object.keys(pool), [txid]);
    assert.equal(sats(pool[txid].fees.base), feeSats);
    assert.ok(await rpc('getrawtransaction', txid) === raw, 'Different transaction bytes');
  }
  const after = await traffic(nodes);
  const delta = field => after[field].map((value, i) => value - before[field][i]);
  const txBytesSentABC = delta('sent');
  const txBytesReceivedABC = delta('received');
  assert.deepEqual(txBytesSentABC.map(n => n > 0), [true, true, false]);
  assert.deepEqual(txBytesReceivedABC.map(n => n > 0), [false, true, true]);
  assert.equal(txBytesReceivedABC[0], 0);
  assert.equal(txBytesSentABC[2], 0);
  return { txid, feeSats, txBytesSentABC, txBytesReceivedABC };
}

async function mine(nodes, miner, payment, height, script, amountSats) {
  const { rpc } = nodes[1];
  const [tip] = await rpc('generatetoaddress', 1, miner);
  await atTip(nodes, tip);
  const { tx } = await rpc('getblock', tip, 2);
  assert.equal(tx.length, 2);
  const confirmed = tx[1];
  assert.equal(confirmed.txid, payment.txid);
  assert.equal(confirmed.vin.length, 1);
  const [input] = confirmed.vin;
  assert.deepEqual(input.txinwitness.map(x => x.length / 2), [3309, 1952]);
  const matches = confirmed.vout.filter(out => out.scriptPubKey.hex === script);
  assert.equal(matches.length, 1);
  const vout = matches[0].n;
  const hashes = await Promise.all(nodes.map(async ({ rpc }) => {
    assert.equal(await rpc('gettxout', input.txid, input.vout), null);
    const output = await rpc('gettxout', payment.txid, vout);
    assert.equal(output.bestblock, tip);
    assert.equal(output.confirmations, 1);
    assert.equal(sats(output.value), amountSats);
    assert.equal(output.scriptPubKey.hex, script);
    assert.deepEqual(await rpc('getrawmempool'), []);
    const state = await rpc('gettxoutsetinfo', 'hash_serialized_3');
    assert.equal(state.height, height);
    assert.equal(state.bestblock, tip);
    assert.match(state.hash_serialized_3, hash);
    return state.hash_serialized_3;
  }));
  assert.equal(new Set(hashes).size, 1);
  return { payment: { ...payment, height, amountSats, vout }, tip, utxoHash: hashes[0] };
}

export async function withInteropMesh(binary, javaScript, makePayment) {
  assert.ok(isAbsolute(binary) && Buffer.isBuffer(javaScript));
  const script = javaScript.toString('hex');
  assert.match(script, /^5220[0-9a-f]{64}$/);
  const root = mkdtempSync(join(tmpdir(), 'qbit-interop-'));
  const children = [];
  async function launch(name, peers = []) {
    const dir = mkdtempSync(join(root, name + '-'));
    const node = await startP2P(binary, dir, { port: await freePort(peers), peers });
    children.push(node);
    return node;
  }

  try {
    const b = await launch('B');
    const a = await launch('A', [b.p2pPort]);
    const c = await launch('C', [b.p2pPort]);
    const nodes = [a, b, c];
    const sender = await wallet(a);
    const receiver = await wallet(c);
    const { address } = await a.rpc('decodescript', script);
    assert.match(address, /^qbcrt1z/);
    const { scriptPubKey } = await c.rpc('validateaddress', receiver.address);
    assert.match(scriptPubKey, /^5220[0-9a-f]{64}$/);
    assert.notEqual(script, scriptPubKey);
    const { address: miner } = await b.rpc('decodescript', '0014' + randomBytes(20).toString('hex'));

    // Mature exactly one coinbase. Subsequent rewards go to a fresh unrelated script.
    await a.rpc('generatetoaddress', 1, sender.address);
    const blocks = await a.rpc('generatetoaddress', 100, miner);
    await atTip(nodes, blocks.at(-1));
    await sender.balance(50 * COIN, 0);
    await receiver.balance(0, 0);
    const initial = await traffic(nodes);
    assert.deepEqual(await b.rpc('listwallets'), []);
    const paid = await sender.unlock('sendqbit', address, CREDIT / COIN, RATE);
    assert.equal(paid.sent, true);
    assert.equal(paid.inputs, 1);
    assert.equal(sats(paid.fee), paid.vsize * RATE);
    const raw = await a.rpc('getrawtransaction', paid.txid);
    const first = await relay(nodes, initial, paid.txid, raw, sats(paid.fee));
    const { payment: credit } = await mine(nodes, miner, first, 102, script, CREDIT);
    await receiver.balance(0, 0);

    // Only the confirmed outpoint, value and receiver script cross the signing boundary.
    const { txid, vout, amountSats } = credit;
    const signed = await makePayment({ txid, vout, amountSats, destination: Buffer.from(scriptPubKey, 'hex') });
    assert.ok(typeof signed === 'string' && /^(?:[a-f0-9]{2})+$/.test(signed), 'Expected signed transaction');
    const decoded = await a.rpc('decoderawtransaction', signed);
    assert.equal(decoded.vin.length, 1);
    assert.equal(decoded.vin[0].txid, txid);
    assert.equal(decoded.vin[0].vout, vout);
    assert.equal(decoded.vout.length, 1);
    assert.equal(decoded.vout[0].scriptPubKey.hex, scriptPubKey);
    assert.equal(sats(decoded.vout[0].value), PAYMENT);
    const baseline = await traffic(nodes);
    const spendId = await a.rpc('sendrawtransaction', signed);
    assert.equal(spendId, decoded.txid);
    const second = await relay(nodes, baseline, spendId, signed, FEE);
    const pending = await receiver.balance(0, PAYMENT);
    const { payment: spend, tip, utxoHash } = await mine(nodes, miner, second, 103, scriptPubKey, PAYMENT);
    const confirmed = await receiver.balance(PAYMENT, 0);
    await sender.balance(50 * COIN - CREDIT - credit.feeSats, 0);
    const minerWallets = await b.rpc('listwallets');
    assert.deepEqual(minerWallets, []);
    return {
      processes: nodes.length, peerCounts: initial.counts, minerWallets: minerWallets.length,
      credit, spend, tip, height: spend.height, utxoHash, pendingSats: sats(pending.unconfirmed),
      spendableSats: sats(confirmed.spendable), walletLocked: confirmed.wallet_locked, cleanShutdown: true,
    };
  } finally {
    try {
      const exits = await Promise.allSettled(children.map(node => node.shutdown()));
      for (const exit of exits) assert.deepEqual(exit, { status: 'fulfilled', value: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
