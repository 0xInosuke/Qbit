import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { keyPathScript, signPayment } from '../core/keypath.mjs';
import { options } from '../core/wallet-cli.mjs';
import { decodeV2Address, preflightV2Payment, v2Policy } from '../core/witness-v2.mjs';
import { NativeIndex } from '../native/index.mjs';

// Independent vectors from Bitcoin Core 32.1 test_framework.segwit_addr, program bytes 0..31.
const qb = 'qbcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0ssn39dp';
const btc = 'bcrt1zqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0s6cwaju';
const raw = Buffer.from('5220000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const qbit = { network: 'qbit-regtest', policy: 'ml-dsa-65' };
const bitcoin = { network: 'bitcoin-regtest', policy: 'p2mr-draft' };

test('paired v2 addresses share script bytes but never cross network boundaries', () => {
  assert.deepEqual(decodeV2Address(qb, qbit.network), raw);
  assert.deepEqual(decodeV2Address(btc, bitcoin.network), raw);
  assert.throws(() => decodeV2Address(qb, bitcoin.network), /network/);
  assert.throws(() => decodeV2Address(btc, qbit.network), /network/);
  assert.throws(() => decodeV2Address(qb), /network/);
  assert.throws(() => decodeV2Address('q' + btc, qbit.network), /checksum/);
  assert.throws(() => decodeV2Address(qb.slice(0, -6) + '90pfgr', qbit.network), /checksum/); // Bech32
  assert.throws(() => decodeV2Address(qb.slice(0, -7) + '3d99ssn', qbit.network), /padding/);
  const send = address => options(['--datadir', 'lab', 'send', 'Wallet', address, '1', '2', '--confirm']);
  assert.equal(send(qb).args[0], qb);
  for (const address of [btc, raw.toString('hex')]) assert.throws(() => send(address), /qbcrt/);
});

test('untrusted v2 scripts do not imply a policy or select a signer', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65');
  const input = { txid: 'ab'.repeat(32), vout: 0, amountSats: 20_000n, publicKey,
    scriptPubKey: keyPathScript(publicKey) };
  const calls = { sign: 0, broadcast: 0 };
  function pay(address, inputs, context) {
    const scriptPubKey = preflightV2Payment(address, inputs, context);
    calls.sign++;
    const hex = signPayment({ inputs: inputs.map(i => ({ ...i, privateKey })),
      outputs: [{ amountSats: 19_000n, scriptPubKey }], feeSats: 1_000n });
    calls.broadcast++; // Broadcast spy only. No network.
    return hex;
  }
  assert.equal(v2Policy(raw, qbit), 'ml-dsa-65');
  assert.equal(v2Policy(raw, bitcoin), 'p2mr-draft');
  assert.equal(v2Policy(raw.subarray(2), qbit), 'unknown');
  for (const context of [undefined, {network:qbit.network}, {policy:qbit.policy},
    {...qbit, policy:bitcoin.policy}, {...bitcoin, policy:qbit.policy}]) {
    assert.equal(v2Policy(raw, context), 'unknown');
    assert.throws(() => pay(qb, [input], context), /network|policy/);
  }
  assert.throws(() => pay(btc, [input], bitcoin), /policy/);
  assert.throws(() => pay(btc, [input], qbit), /network/);
  assert.throws(() => pay('q' + btc, [input], qbit), /checksum/);
  assert.throws(() => pay(raw, [input], qbit), /network/);
  assert.throws(() => pay(qb, [], qbit), /Missing/);
  const wrong = { ...input, vout: 1, publicKey: generateKeyPairSync('ml-dsa-65').publicKey };
  assert.throws(() => pay(qb, [input, wrong], qbit), /does not match/);
  assert.deepEqual(calls, { sign: 0, broadcast: 0 });
  assert.ok(pay(qb, [input], qbit).includes(raw.toString('hex')));
  assert.deepEqual(calls, { sign: 1, broadcast: 1 });
});

test('native explorer preserves the QBIT destination and leaves unlabeled scripts unattributed', async () => {
  const hash = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
  const txid = '01'.repeat(32);
  const scriptPubKey = { hex: raw.toString('hex') };
  const rpc = {
    getblockchaininfo: { chain:'regtest', pruned:false, blocks:0, bestblockhash:hash },
    getnetworkinfo: { version:320100, connections:0 }, getpeerinfo: [], getblockhash:hash,
    help:'getnewqbitaddress "label"', getmempoolinfo:{loaded:true},
    getrawmempool:{txids:[], mempool_sequence:0},
    getblock:{hash, height:0, confirmations:1, time:1, size:200, weight:800, nTx:1,
      tx:[{txid, vin:[{coinbase:'00'}], vout:[{n:0, value:50, scriptPubKey}]}]}
  };
  async function inspect(address) {
    scriptPubKey.address = address;
    const index = new NativeIndex(async method => rpc[method]);
    await index.refresh();
    return index.view({q:txid}).item.outputs[0].address;
  }
  assert.equal(await inspect(qb), qb);
  assert.equal(await inspect(), null);
  await assert.rejects(inspect(btc), /refresh/);
});
