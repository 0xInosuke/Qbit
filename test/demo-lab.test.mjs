import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemoWallet, fundDemoWallet } from '../shared/demo-lab.mjs';

test('demo actions hold the wallet unlocked only until the action settles', async () => {
  const calls = [];
  let passphrase;
  async function rpc(method, name, disableKeys, blank, secret) {
    assert.deepEqual([method, name, disableKeys, blank], ['createwallet', 'demo', false, true]);
    passphrase = secret;
  }
  rpc.wallet = name => {
    assert.equal(name, 'demo');
    return async (method, ...args) => {
      if (method === 'walletpassphrase') {
        assert.ok(args[0] === passphrase && args[1] === 60);
      }
      calls.push(method);
      if (method === 'sendqbit') {
        assert.deepEqual(args, ['recipient', 7, 2]);
        return { sent: true };
      }
    };
  };

  const wallet = await createDemoWallet(rpc, 'demo', 60);
  assert.deepEqual(await wallet.send('recipient', 7), { sent: true });
  await assert.rejects(wallet.unlocked(async client => {
    await client('getnewqbitaddress');
    calls.push('failure');
    throw new Error('Interrupted request');
  }), /Interrupted request/);
  assert.deepEqual(calls, [
    'walletpassphrase', 'sendqbit', 'walletlock',
    'walletpassphrase', 'getnewqbitaddress', 'failure', 'walletlock',
  ]);
});

test('demo funding matures only the requested rewards before wallet reads', async () => {
  const calls = [];
  async function rpc(method, ...args) {
    if (method === 'decodescript') {
      assert.match(args[0], /^0014[0-9a-f]{40}$/);
      return { address: 'miner' };
    }
    calls.push([method, ...args]);
  }
  assert.equal(await fundDemoWallet(rpc, 'sender', 2), 'miner');
  assert.deepEqual(calls, [
    ['generatetoaddress', 2, 'sender'],
    ['generatetoaddress', 100, 'miner'],
    ['syncwithvalidationinterfacequeue'],
  ]);
});
