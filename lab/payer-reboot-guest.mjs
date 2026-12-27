// A returning VM starts with its NIC down. For a process trial, reserve a
// loopback port before Core starts and refuse every dial until the disk audit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { runGuest } from './payer-reorg-guest.mjs';

const host = '127.0.0.1';

async function loopbackGate(hub) {
  assert.ok(Number.isInteger(hub) && hub > 0 && hub <= 65535);
  let enabled = false;
  const sockets = new Set();
  const server = createServer({ pauseOnConnect: true }, local => {
    if (!enabled) return local.destroy();
    const remote = connect({ host, port: hub });
    for (const socket of [local, remote]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        sockets.delete(socket);
        (socket === local ? remote : local).destroy();
      });
    }
    remote.once('connect', () => local.pipe(remote).pipe(local));
  });
  server.listen({ host, port: 0, exclusive: true });
  await once(server, 'listening');
  return {
    port: server.address().port,
    open() { enabled = true; },
    async close() {
      enabled = false;
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

async function diskGate(dir, vm, hub) {
  const chain = lstatSync(join(dir, 'regtest'), { throwIfNoEntry: false });
  if (!chain) return;
  assert.ok(chain.isDirectory());
  if (!vm) return loopbackGate(hub);
  const nicUp = () => Boolean(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1);
  assert.equal(nicUp(), false);
  return {
    port: hub,
    open() {
      assert.equal(nicUp(), false);
      execFileSync('/bin/ip', ['link', 'set', 'eth0', 'up']);
      assert.equal(nicUp(), true);
    },
  };
}

await runGuest({ exitOnResume: true, diskGate });
