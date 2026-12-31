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

// QBIT requires confirmation even when Core trusts the sender's own change.
export function checkAccounting(balance, mine, entry, { amount, fee, tip, isChange }) {
  const confirmed = tip !== undefined;
  const trusted = confirmed || isChange;
  assert.equal(balance.wallet_locked, true);
  assert.equal(balance.spendable, confirmed ? amount : 0);
  assert.equal(balance.unconfirmed, confirmed ? 0 : amount);
  assert.equal(mine.trusted, trusted ? amount : 0);
  assert.equal(mine.untrusted_pending, trusted ? 0 : amount);
  assert.equal(entry.confirmations, confirmed ? 1 : 0);
  assert.equal(entry.blockhash, tip);
  assert.equal(entry.amount, isChange ? -payment : payment);
  assert.equal(entry.fee, isChange ? -fee : undefined);
  assert.deepEqual(entry.details.map(d => [d.category, d.amount]),
    [[isChange ? 'send' : 'receive', entry.amount]]);
}

async function snapshot(rpc, { txid, change, tip, source, target, fee }) {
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
    assert.equal((await wallet('getwalletinfo')).unlocked_until, 0);
    checkAccounting(balance, (await wallet('getbalances')).mine, await wallet('gettransaction', txid),
      { amount, fee, tip, isChange });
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

async function reorganize(rpc, peer, expected, before, miner) {
  const { tip, txid, fee } = expected;
  // A separately mined branch wins on work alone. Neither side invalidates a block.
  for (let h = 1; h <= 101; ++h) {
    const hash = await rpc('getblockhash', h);
    assert.equal(await peer('submitblock', await rpc('getblock', hash, 0)), null);
  }
  const [fork, head] = await peer('generatetoaddress', 2, miner);
  assert.equal(await rpc('submitblock', await peer('getblock', fork, 0)), 'inconclusive');
  assert.equal(await rpc('getbestblockhash'), tip);
  assert.equal(await rpc('submitblock', await peer('getblock', head, 0)), null);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(await rpc('getbestblockhash'), head);
  assert.equal((await rpc('getblockheader', tip)).confirmations, -1);
  assert.deepEqual(await rpc('getrawmempool'), [txid]);
  assert.equal((await rpc('getmempoolentry', txid)).fees.base, fee);
  for (const [name, role] of [['sender', 'change'], ['receiver', 'receive']]) {
    const wallet = rpc.wallet(name);
    const { coin } = before[role];
    checkAccounting(await wallet('getqbitbalance'), (await wallet('getbalances')).mine,
      await wallet('gettransaction', txid), { amount: coin.amount, fee, isChange: role === 'change' });
    assert.deepEqual(await wallet('listunspent'), []);
    const pending = await wallet('listunspent', 0);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].confirmations, 0);
    for (const field of ['txid', 'vout', 'amount', 'address', 'scriptPubKey'])
      assert.equal(pending[0][field], coin[field]);
    assert.equal(await rpc('gettxout', txid, coin.vout, false), null);
  }

  const [replacement] = await rpc('generatetoaddress', 1, miner);
  await rpc('syncwithvalidationinterfacequeue');
  assert.equal(await peer('submitblock', await rpc('getblock', replacement, 0)), null);
  assert.equal(await peer('getbestblockhash'), replacement);
  assert.equal(await peer('verifychain', 4, 0), true);
  const digest = async call => (await call('gettxoutsetinfo', 'hash_serialized_3')).hash_serialized_3;
  const local = await digest(rpc);
  assert.match(local, /^[0-9a-f]{64}$/);
  assert.equal(await digest(peer), local);
  return replacement;
}

async function run(binary, binarySha256, reorg) {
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
    const expected = { txid, change, tip, source, target, fee };
    const before = await snapshot(rpc, expected);
    if (reorg) {
      const peer = await start(binary, mkdtempSync(join(dir, 'fork-')));
      try {
        expected.tip = await reorganize(rpc, peer.rpc, expected, before, miner);
        assert.deepEqual(await snapshot(rpc, expected), before);
      } finally {
        assert.equal(await peer.shutdown(), 0);
      }
    }
    assert.equal(await node.shutdown(), 0);
    node = null;
    node = await start(binary, dir);
    for (const name of ['sender', 'receiver']) await node.rpc('loadwallet', name);
    assert.deepEqual(await snapshot(node.rpc, expected), before);
    if (reorg) {
      assert.equal((await node.rpc('getblockheader', tip)).confirmations, -1);
      assert.equal(await node.rpc('getblockcount'), 104);
    }
    assert.equal(await node.rpc('verifychain', 4, 0), true);
    return { checkedAt: new Date().toISOString(), node: process.version, coreVersion: version,
      binarySha256, network: qbit.network, connections: 0, height: await node.rpc('getblockcount'),
      daemonRestarts: 1, lockedWallets: 2, receiveSats: sats(payment), changeSats: sats(change),
      feeSats: sats(fee), confirmedOutputsPreserved: 2, rawPolicy: 'unknown', policy: qbit.policy,
      ...(reorg && { reorg: { forkHeight: 101, detachedHeight: 102, pendingHeight: 103,
        replacementHeight: 104, pendingTransactions: 1, oldBlockInactive: true, matchingUtxoDigest: true } }),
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
  const reorg = process.argv[4] === '--reorg';
  assert.equal(process.argv.length, reorg ? 5 : 4, 'Expected an offline lab binary, SHA-256 and optional --reorg');
  console.log(JSON.stringify(await run(resolve(process.argv[2]), process.argv[3], reorg), null, 2));
}
