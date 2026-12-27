// The guest keeps all viewer credentials in memory. Only public chain
// observations and checks of the two request panels leave the guest.
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createReceiveReader } from '../wallet/rpc.mjs';
import { startWallet } from '../wallet/server.mjs';

async function request(url, session) {
  const headers = { authorization: 'Bearer ' + session };
  const response = await new Promise((resolve, reject) => {
    const client = get(url + '/api', { agent: false, headers }, resolve);
    client.setTimeout(15_000, () => client.destroy(new Error('Receiver read timeout')));
    client.on('error', reject);
  });
  assert.equal(response.headers['cache-control'], 'no-store');
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) body += chunk;
  return { status: response.statusCode, data: JSON.parse(body) };
}

async function openPanel({ datadir, root, name, port }, { address }) {
  const reader = createReceiveReader({ datadir, port, name, address });
  let interrupt = false;
  const server = await startWallet({
    wallet: reader.wallet, receive: { address }, root,
    rpc(method, ...args) {
      if (interrupt) throw new Error('Injected receiver read failure');
      return reader.rpc(method, ...args);
    },
  });
  const session = new URLSearchParams(new URL(server.link).hash.slice(1)).get('session');
  const read = () => request(server.url, session);
  let last;

  async function reject(other) {
    const response = await request(server.url, other);
    assert.equal(response.status, 401);
    assert.deepEqual(Object.keys(response.data), ['error']);
  }

  async function live(wallet, target) {
    const { status, data } = await read();
    assert.equal(status, 200);
    assert.ok(Number.isSafeInteger(data.updatedAt) && data.updatedAt > 0);
    // The balance and recent history belong to the entire wallet. Only
    // the request panel is scoped to this session's saved destination.
    assert.deepEqual(data, {
      ...wallet, updatedAt: data.updatedAt, receive: { ...target, saved: true },
    });
    last = data;
    return data.receive;
  }

  async function stale(inject) {
    assert.ok(last);
    interrupt = inject;
    try {
      const { status, data } = await read();
      assert.equal(status, 200);
      const { receive, ...previous } = last;
      assert.deepEqual(data, { ...previous, stale: true, walletLocked: null, receipts: [] });
      const { height, tip, stale, walletLocked, receipts } = data;
      return { height, tip, stale, walletLocked, receipts, requestHidden: !Object.hasOwn(data, 'receive') };
    } finally {
      interrupt = false;
    }
  }

  return { live, stale, reject, session, close: server.close };
}

export function receiverView() {
  const panels = [];
  let stopped;

  async function close() {
    await Promise.all(panels.splice(0).map(panel => panel.close()));
  }

  async function fallback(inject) {
    assert.equal(panels.length, 2);
    const [first, second] = await Promise.all(panels.map(panel => panel.stale(inject)));
    assert.deepEqual(first, second);
    return first;
  }

  async function daemonStopped() {
    // Real loss of the old daemon and its cookie. Keep both caches alive
    // until they have demonstrated that they drop the payment details.
    const cached = await fallback(false);
    stopped = { cached, sessions: panels.map(panel => panel.session) };
    await close();
  }

  async function observe(options, { wallet, requests, untouched }) {
    const previous = stopped;
    const cached = panels.length ? await fallback(true) : previous?.cached ?? null;
    if (!panels.length) {
      for (const target of requests) panels.push(await openPanel(options, target));
    }
    assert.equal(panels.length, 2);
    const [first, second] = panels;
    await first.reject(second.session);
    await second.reject(first.session);
    if (previous) {
      for (const panel of panels) {
        for (const old of previous.sessions) await panel.reject(old);
      }
      stopped = undefined;
    }
    const paid = await first.live(wallet, wallet.receive);
    const unpaid = await second.live(wallet, untouched);
    const { height, tip, peers, walletLocked, stale, spendableSats, pendingSats } = wallet;
    return {
      height, tip, peers, walletLocked, stale, spendableSats, pendingSats, paid, unpaid,
      separateSessions: true, fallback: cached, ...(previous && { previousSessionRejected: true }),
    };
  }

  return { observe, daemonStopped, close };
}
