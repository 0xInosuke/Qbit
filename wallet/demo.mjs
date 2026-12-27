// The viewer receives a read-only transport bound to the receiving wallet.
// All temporary keys stay in Core.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { saveBackup } from './request-backup.mjs';
import { newRequest, readRequests } from './requests.mjs';
import { createReceiveReader, createWalletReader } from './rpc.mjs';
import { options, quiet, startWallet, terminal } from './server.mjs';

async function setup({ rpc, datadir, port }) {
  const sender = await createDemoWallet(rpc, 'sender', 30);
  const receiver = await createDemoWallet(rpc, 'receiver', 30);
  const funding = await sender.newAddress();
  const to = await receiver.newAddress();
  const request = await receiver.unlocked(wallet => newRequest(wallet, datadir, 250_000_000));
  await saveBackup(receiver.client, join(datadir, 'before-payment.dat'));
  assert.deepEqual(await readRequests(receiver.client, datadir), [request]);

  const miner = await fundDemoWallet(rpc, funding, 2);
  const first = await sender.send(to, 7);
  await rpc('generatetoaddress', 1, miner);
  await rpc('syncwithvalidationinterfacequeue');
  const second = await sender.send(request.address, 2.5);
  await rpc('syncwithvalidationinterfacequeue');
  assert.deepEqual(await rpc('getrawmempool'), [second.txid]);
  assert.equal((await sender.client('getwalletinfo')).unlocked_until, 0);

  const reader = createWalletReader({ datadir, port, name: 'receiver' });
  const funds = await reader.wallet('getqbitbalance');
  assert.deepEqual([funds.wallet_locked, funds.spendable, funds.unconfirmed], [true, 7, 2.5]);
  return { rpc, reader, miner, datadir, port, target: request.address, first: first.txid, second: second.txid };
}

export async function fixture(binary) {
  quiet();
  // Core's lab setup helper uses global fetch. A proxy-enabled process
  // could forward loopback RPC during setup, before the private reader exists.
  const flags = [process.env.NODE_OPTIONS, ...process.execArgv];
  if (process.env.NODE_USE_ENV_PROXY === '1' || flags.some(flag => /--use[-_]env[-_]proxy/.test(flag))) {
    throw new Error('Disable environment proxy mode for the disposable demo');
  }
  return startDemoLab(binary, 'qbit-wallet-view-', setup);
}

export async function runDemo({ binary, port = 0, seconds = 30 }) {
  if (!Number.isInteger(seconds) || seconds < 3 || seconds > 3600) {
    throw new Error('Invalid interval');
  }
  const lab = await fixture(binary);
  let server, timer, closing, block;

  async function finish() {
    clearTimeout(timer);
    try {
      await Promise.all([server?.close(), block]);
    } finally {
      await lab.close();
    }
  }

  try {
    const receive = { address: lab.target };
    const reader = createReceiveReader({
      datadir: lab.datadir, port: lab.port, name: 'receiver', address: lab.target,
    });
    server = await startWallet({ ...reader, port, receive, root: lab.datadir });
    timer = setTimeout(() => {
      block = lab.rpc('generatetoaddress', 1, lab.miner).catch(() => {
        console.error('Demo mining failed. Stop this disposable session and open a new one.');
      });
    }, seconds * 1000);
    return { link: server.link, url: server.url, close: () => closing ??= finish() };
  } catch (error) {
    await finish();
    throw error;
  }
}

if (import.meta.main) {
  await terminal(
    () => runDemo(options(process.argv.slice(2), true)),
    'Use node wallet/demo.mjs --binary bin/qbitd-lab [--seconds 30] [--port PORT]',
  );
}
