// Exercise a known launch failure on our own loopback listener, then start
// the same regtest daemon on the released port with an empty data directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startP2P } from '../core/p2p-node.mjs';
import { observeStartup, startupFailure } from './startup-report.mjs';

const file = path => readFileSync(new URL('../' + path, import.meta.url));
const expectedDaemon = JSON.parse(file('evidence/v0.9/guard.json')).daemonSHA256;
const digest = data => createHash('sha256').update(data).digest('hex');
const inputs = ['lab/check-startup.mjs', 'lab/startup-report.mjs', 'core/p2p-node.mjs'];

function sources() {
  return Object.fromEntries(inputs.map(path => [path, digest(file(path))]));
}

export function verifyStartupReport(report) {
  const { completedUTC } = report;
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.deepEqual(report, {
    result: 'pass', completedUTC, daemonSHA256: expectedDaemon, source_sha256: sources(),
    occupied: {
      phase: 'readiness', category: 'early-exit', exitCode: 1, signal: null, shutdownRequested: false,
    },
    released: { samePort: true, networkActive: true, connections: 0, height: 0, shutdown: 0 },
  });
  return report;
}

async function launch(binary, port, probe) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-startup-'));
  try {
    const start = () => startP2P(binary, dir, { port });
    const node = await observeStartup(binary, start);
    let shutdown;
    try {
      await probe(node);
    } finally {
      shutdown = await node.shutdown();
    }
    return shutdown;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function exercise(binary) {
  const daemonSHA256 = digest(readFileSync(binary));
  assert.equal(daemonSHA256, expectedDaemon, 'Use the pinned private P2P build');
  const listener = createServer(socket => socket.destroy());
  listener.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(listener, 'listening');
  const { port } = listener.address();
  let occupied;
  try {
    await launch(binary, port, () => assert.fail('Daemon started with the test listener active'));
  } catch (error) {
    occupied = startupFailure(error).startup;
    if (!occupied) throw error;
  } finally {
    await new Promise(done => listener.close(done));
  }
  const released = {};
  released.shutdown = await launch(binary, port, async node => {
    const info = await node.rpc('getnetworkinfo');
    released.samePort = node.p2pPort === port;
    released.networkActive = info.networkactive;
    released.connections = info.connections;
    released.height = await node.rpc('getblockcount');
  });
  return verifyStartupReport({
    result: 'pass', completedUTC: new Date().toISOString(), daemonSHA256,
    source_sha256: sources(), occupied, released,
  });
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 3);
    console.log(JSON.stringify(await exercise(resolve(process.argv[2])), null, 2));
  } catch {
    console.error('Private daemon startup check failed. Supply the pinned qbitd-p2p executable.');
    process.exitCode = 1;
  }
}
