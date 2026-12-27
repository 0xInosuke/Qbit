// Bare regtest nodes exchange pages over the authenticated guest mesh.
// The console carries commands and public observations only.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { loadLink } from '../link.mjs';
import { start } from '../core/test-core.mjs';
import { applyBatch, blockBatch, locatorFor, verifyLab } from '../core/private-relay.mjs';
import { recoveryPuller } from '../core/recovery-relay.mjs';
import { relayRpc } from '../core/relay-cli.mjs';
import { listenTransport, requestBlocks, StaleLocatorError } from '../core/relay-transport.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const emit = (event, data) => console.log('QBIT ' + JSON.stringify({ id, boot, event, ...data }));
const link = loadLink('/link');
const port = 4719;
const graceMs = 1500;
let stage = 'startup';

async function until(ready) {
  const end = performance.now() + 40_000;
  while (!await ready()) {
    assert.ok(performance.now() < end, 'Delayed reply exceeded its deadline');
    await delay(50);
  }
}

// Keep the existing mTLS server, parser and serializer. Capture only the
// first authenticated response from A to C so we can observe cancellation.
function source(rpc) {
  let hold;
  const observed = {
    host: link.host,
    createServer: handler => link.createServer((req, res) => {
      if (hold && req.socket.remoteAddress === link.remotes[1]) hold.first ??= res;
      handler(req, res);
    }),
  };
  async function serve(locator) {
    if (!hold) return blockBatch(rpc, locator);
    const state = hold;
    state.anchors.push(locator[0]);
    if (state.anchors.length > 1) return blockBatch(rpc, locator);
    const began = performance.now();
    const page = await blockBatch(rpc, locator);
    state.fullBytes = Buffer.byteLength(JSON.stringify(page));
    await until(() => performance.now() - began > graceMs + 100 &&
      (state.refresh ? state.anchors.length === 2 && state.first.destroyed : state.release));
    state.delayMs = Math.floor(performance.now() - began);
    state.closedBeforeHeaders = state.first.destroyed && !state.first.headersSent;
    return page;
  }
  return {
    listen: () => listenTransport({ link: observed, port, serve }),
    arm(refresh) {
      assert.ok(id === 'A' && !hold);
      hold = { refresh, anchors: [] };
    },
    release() {
      assert.ok(id === 'A' && hold && !hold.refresh);
      hold.release = true;
    },
    async report() {
      if (!hold) return {};
      await until(() => hold.delayMs !== undefined);
      const { anchors, delayMs, closedBeforeHeaders, fullBytes, refresh } = hold;
      assert.equal(closedBeforeHeaders, refresh);
      hold = undefined;
      return { anchors, delayMs, closedBeforeHeaders, fullBytes };
    },
  };
}

async function pull(rpc, refresh) {
  const requests = [];
  const fetchPage = async (host, locator, signal) => {
    const row = { host, anchor: locator[0], bytes: 0, cancelled: false };
    requests.push(row);
    try {
      const page = await requestBlocks(link, host, port, locator, refresh ? signal : undefined);
      row.bytes = page.bytes;
      return page;
    } catch (error) {
      row.cancelled = error instanceof StaleLocatorError && signal?.aborted === true;
      throw error;
    }
  };
  assert.equal(id, 'C');
  const sync = await recoveryPuller({ rpc, hosts: link.remotes, graceMs, fetchPage })();
  return { graceMs, requests, sync };
}

async function run() {
  const node = await start('/bin/qbitd', '/data');
  const local = relayRpc('/data', node.port);
  await verifyLab(local);
  const server = source(local);
  const stop = id === 'C' ? undefined : await server.listen();
  const status = async () => {
    const { blocks: height, bestblockhash: tip, chainwork } = await node.rpc('getblockchaininfo');
    const { size: pending } = await node.rpc('getmempoolinfo');
    return { height, tip, chainwork, pending };
  };
  const offline = !(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1);
  emit('ready', { kernel: release(), node: process.version, core: node.version,
    ip: link.host, peers: link.remotes, offline, ...await status() });
  let control;
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    stage = command;
    let details = {};
    switch (command) {
      case 'mine': {
        assert.equal(id, 'A');
        const script = '0014' + randomBytes(20).toString('hex');
        const { address } = await node.rpc('decodescript', script);
        await node.rpc('generatetoaddress', 8, address);
        break;
      }
      case 'seed': {
        assert.equal(id, 'B');
        const locator = await locatorFor(local);
        const { data, bytes } = await requestBlocks(link, link.remotes[0], port, locator);
        const { accepted, duplicate, staged } = await applyBatch(local, locator, data);
        details = { anchor: locator[0], bytes, accepted, duplicate, staged };
        break;
      }
      case 'hold-control': server.arm(false); break;
      case 'hold-refresh': server.arm(true); break;
      case 'release': server.release(); break;
      case 'control':
        // A cannot release its full page until C has accepted B's blocks.
        assert.ok(id === 'C' && !control);
        control = pull(local, false);
        await until(async () => await node.rpc('getblockcount') === 8);
        break;
      case 'collect':
        assert.ok(control);
        details = await control;
        control = undefined;
        break;
      case 'refresh':
        details = await pull(local, true);
        break;
      case 'audit': {
        await verifyLab(local);
        assert.equal(await node.rpc('verifychain', 4, 0), true);
        const { hash_serialized_3: utxoHash } = await node.rpc('gettxoutsetinfo', 'hash_serialized_3');
        assert.match(utxoHash, /^[0-9a-f]{64}$/);
        details = { verified: true, utxoHash, ...await server.report() };
        break;
      }
      case 'halt': {
        await stop?.();
        const final = await status();
        assert.equal(await node.shutdown(), 0);
        emit(command, { ...final, daemonStopped: true });
        return;
      }
      default: throw new Error('Unknown command');
    }
    emit(command, { ...await status(), ...details });
  }
  throw new Error('Closed console');
}

try {
  await run();
  process.exit(0);
} catch (error) {
  const line = error.stack?.match(/native-guest\.mjs:(\d+):/)?.[1];
  emit('error', { stage, line, code: error.code });
  process.exit(1);
}
