// Explicit offline regtest exercise with two temporary encrypted wallets.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeV2Address, v2Policy } from './witness-v2.mjs';

const qbit = { network: 'qbit-regtest', policy: 'ml-dsa-65' };
const bitcoin = 'bcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0s6cwaju';
const payment = 12;
const sats = coins => Math.round(coins * 100_000_000);

// The payment destination and the two wallets are independent of output order.
export function checkAttribution(output, owner, other, change) {
  const { address, hex } = output.scriptPubKey;
  const script = decodeV2Address(address, qbit.network);
  assert.equal(script.toString('hex'), hex);
  assert.equal(v2Policy(script), 'unknown');
  assert.equal(v2Policy(script, qbit), 'ml-dsa-65');
  assert.throws(() => decodeV2Address(address, 'bitcoin-regtest'), /network/);
  for (const info of [owner, other]) {
    assert.equal(info.address, address);
    assert.equal(info.scriptPubKey, hex);
    assert.equal(info.witness_version, 2);
    assert.equal(info.witness_program, hex.slice(4));
  }
  assert.equal(owner.ismine, true);
  assert.equal(other.ismine, false);
  assert.equal(owner.ischange, change);
  assert.equal(other.ischange, false);
  assert.deepEqual(owner.labels, change ? [] : ['receiver']);
}

async function snapshot(rpc, { txid, change, tip, source, target }) {
  assert.equal(await rpc('getbestblockhash'), tip);
  assert.deepEqual(await rpc('getrawmempool'), []);
  const block = await rpc('getblock', tip, 2);
  const tx = block.tx.find(t => t.txid === txid);
  assert.equal(tx.vout.length, 2);
  const sender = rpc.wallet('sender'), receiver = rpc.wallet('receiver');
  for (const invalid of [bitcoin, 'q' + bitcoin]) {
    assert.equal((await rpc('validateaddress', invalid)).isvalid, false);
    for (const wallet of [sender, receiver])
      await assert.rejects(wallet('getaddressinfo', invalid), { code: -5 });
  }
  async function inspect(wallet, other, isChange, amount) {
    const balance = await wallet('getqbitbalance');
    assert.equal(balance.wallet_locked, true);
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    assert.equal(balance.spendable, amount);
    assert.equal((await wallet('getbalances')).mine.trusted, amount);
    const coins = await wallet('listunspent');
    assert.equal(coins.length, 1);
    const [coin] = coins;
    assert.equal(coin.txid, txid);
    assert.equal(coin.amount, amount);
    assert.equal(coin.confirmations, 1);
    const out = tx.vout.find(o => o.n === coin.vout);
    assert.equal(out.value, amount);
    assert.equal(out.scriptPubKey.address, coin.address);
    assert.equal(out.scriptPubKey.hex, coin.scriptPubKey);
    assert.equal(coin.address === target, !isChange);
    assert.notEqual(coin.address, source);
    assert.equal((await rpc('decodescript', coin.scriptPubKey)).address, coin.address);
    const info = await wallet('getaddressinfo', coin.address);
    checkAttribution(out, info, await other('getaddressinfo', coin.address), isChange);
    return { coin, balance };
  }
  return { receive: await inspect(receiver, sender, false, payment),
    change: await inspect(sender, receiver, true, change) };
}

async function run(binary, binarySha256) {
  assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), binarySha256);
  assert.equal(process.env.NODE_USE_ENV_PROXY === '1' || /--use[-_]env[-_]proxy/.test(
    [process.env.NODE_OPTIONS, ...process.execArgv].join(' ')), false);
  const { start } = await import('./test-core.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'qbit-address-'));
  let node;
  try {
    node = await start(binary, dir);
    const { rpc, version } = node;
    assert.equal(version, 320100);
    async function create(name) {
      const secret = randomBytes(32).toString('hex');
      await rpc('createwallet', name, false, true, secret);
      const wallet = rpc.wallet(name);
      await wallet('walletpassphrase', secret, 120);
      const address = await wallet('getnewqbitaddress', name);
      await wallet('walletlock');
      return { wallet, address, secret };
    }
    const { wallet, address: source, secret } = await create('sender');
    const { address: target } = await create('receiver');
    const { address: miner } = await rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
    await rpc('generatetoaddress', 1, source);
    await rpc('generatetoaddress', 100, miner);
    await rpc('syncwithvalidationinterfacequeue');
    await wallet('walletpassphrase', secret, 120);
    const { sent, txid, change, fee } = await wallet('sendqbit', target, payment, 2);
    await wallet('walletlock');
    assert.equal(sent, true);
    assert.ok(change > 0 && fee > 0);
    assert.equal(sats(payment) + sats(change) + sats(fee), sats(50));
    const [tip] = await rpc('generatetoaddress', 1, miner);
    await rpc('syncwithvalidationinterfacequeue');
    const expected = { txid, change, tip, source, target };
    const before = await snapshot(rpc, expected);
    assert.equal(await node.shutdown(), 0);
    node = null;
    node = await start(binary, dir);
    for (const name of ['sender', 'receiver']) await node.rpc('loadwallet', name);
    assert.deepEqual(await snapshot(node.rpc, expected), before);
    assert.equal(await node.rpc('verifychain', 4, 0), true);
    return { checkedAt: new Date().toISOString(), node: process.version, coreVersion: version,
      binarySha256, network: qbit.network, connections: 0, height: await node.rpc('getblockcount'),
      daemonRestarts: 1, lockedWallets: 2, receiveSats: sats(payment), changeSats: sats(change),
      feeSats: sats(fee), confirmedOutputsPreserved: 2, rawPolicy: 'unknown', policy: qbit.policy,
      foreignAddressRejected: true, prefixRewriteRejected: true, verifyChain: true };
  } finally {
    try {
      if (node) assert.equal(await node.shutdown(), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 4, 'Pass the offline qbitd-lab binary and its expected SHA-256');
  console.log(JSON.stringify(await run(resolve(process.argv[2]), process.argv[3]), null, 2));
}
