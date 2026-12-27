// Only the disposable demo controllers can start, fund or unlock a wallet.
// The HTTP servers receive separate read-only clients.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from '../core/test-core.mjs';

export async function startDemoLab(binary, prefix, setup) {
  const datadir = mkdtempSync(join(tmpdir(), prefix));
  let node;

  async function close() {
    try {
      if (node) assert.equal(await node.shutdown(), 0);
    } finally {
      rmSync(datadir, { recursive: true, force: true });
    }
  }

  try {
    node = await start(resolve(binary), datadir);
    const fixture = await setup({ rpc: node.rpc, port: node.port, datadir });
    return { ...fixture, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function createDemoWallet(rpc, name, unlockSeconds) {
  const passphrase = randomBytes(32).toString('hex');
  await rpc('createwallet', name, false, true, passphrase);
  const client = rpc.wallet(name);

  async function unlocked(action) {
    await client('walletpassphrase', passphrase, unlockSeconds);
    try {
      return await action(client);
    } finally {
      await client('walletlock');
    }
  }

  return {
    client,
    unlocked,
    newAddress: () => unlocked(wallet => wallet('getnewqbitaddress')),
    send: (address, amount) => unlocked(wallet => wallet('sendqbit', address, amount, 2)),
  };
}

export async function fundDemoWallet(rpc, address, rewards) {
  // Mature the selected rewards without crediting later blocks to the wallet.
  const script = '0014' + randomBytes(20).toString('hex');
  const { address: miner } = await rpc('decodescript', script);
  await rpc('generatetoaddress', rewards, address);
  await rpc('generatetoaddress', 100, miner);
  await rpc('syncwithvalidationinterfacequeue');
  return miner;
}
