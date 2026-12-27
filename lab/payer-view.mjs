// Keep one authenticated viewer session across the branch switch. The index
// and the viewer read Core independently. Neither receives the other's data.
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createWalletReader } from '../wallet/rpc.mjs';
import { startWallet } from '../wallet/server.mjs';

async function request(server, authorized = true) {
  const headers = {};
  if (authorized) {
    const session = new URLSearchParams(new URL(server.link).hash.slice(1)).get('session');
    headers.authorization = 'Bearer ' + session;
  }
  const response = await new Promise((resolve, reject) => {
    const client = get(server.url + '/api', { headers, agent: false }, resolve);
    client.setTimeout(15_000, () => client.destroy(new Error('Wallet read timeout')));
    client.on('error', reject);
  });
  assert.equal(response.headers['cache-control'], 'no-store');
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) body += chunk;
  return { status: response.statusCode, data: JSON.parse(body) };
}

export async function openPayerView(datadir, port) {
  const reader = createWalletReader({ datadir, port, name: 'payer' });
  let unavailable = false;
  let last;
  const server = await startWallet({
    wallet: reader.wallet,
    rpc(method, ...args) {
      if (unavailable) throw new Error('Injected viewer read failure');
      return reader.rpc(method, ...args);
    },
  });

  async function observe(index) {
    assert.equal((await request(server, false)).status, 401);
    // Interrupt the viewer's read only. Core and its peer stay untouched.
    unavailable = true;
    const fallback = await request(server);
    unavailable = false;
    if (last) {
      assert.deepEqual(fallback, { status: 200, data: { ...last, stale: true, walletLocked: null } });
    } else {
      assert.deepEqual(fallback, { status: 503, data: { error: 'Wallet unavailable' } });
    }

    const { status, data } = await request(server);
    assert.equal(status, 200);
    const { updatedAt, ...view } = data;
    assert.ok(Number.isSafeInteger(updatedAt) && updatedAt > 0);
    assert.equal(index.stale, false);
    assert.deepEqual(view, {
      height: index.height, tip: index.tip, peers: index.peers, stale: false, walletLocked: true,
      spendableSats: index.change.spendableSats, pendingSats: index.change.pendingSats,
      lockedSats: 0, immatureSats: 0, receipts: [],
    });
    last = data;
    return { ...view, fallbackHeight: fallback.data.height ?? null, fallbackTip: fallback.data.tip ?? null };
  }

  return { observe, close: server.close };
}
