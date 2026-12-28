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
import { requestFreshBlocks } from '../core/body-refresh.mjs';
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

// Delay only the first body from A to C. The pinned transport still
// authenticates the peer, parses the request and serializes the response.
function source(rpc) {
  let hold;
  const observed = {
    host: link.host,
    createServer: handler => link.createServer(async (req, res) => {
      const state = hold;
      if (!state || state.claimed || req.socket.remoteAddress !== link.remotes[1]) {
        return handler(req, res);
      }
      state.claimed = true;
      let body;
      await handler(req, {
        get destroyed() { return res.destroyed; },
        writeHead(status, headers) {
          res.writeHead(status, headers);
          res.flushHeaders();
        },
        end(value) { body = value; },
      });
      state.headersSent = res.headersSent && res.statusCode === 200;
      const bytes = Buffer.from(body);
      state.fullBytes = bytes.length;
      if (state.partial) res.write(bytes.subarray(0, 1));
      const began = performance.now();
      await until(() => performance.now() - began > graceMs + 100 &&
        (state.refresh ? state.anchors.length === 2 && res.destroyed : state.release));
      state.delayMs = Math.floor(performance.now() - began);
      state.closedBeforeBody = res.destroyed && !state.partial;
      if (state.partial) assert.equal(res.destroyed, false);
      if (!res.destroyed) res.end(bytes.subarray(state.partial ? 1 : 0));
    }),
  };
  const serve = locator => {
    hold?.anchors.push(locator[0]);
    return blockBatch(rpc, locator);
  };
  return {
    listen: () => listenTransport({ link: observed, port, serve }),
    arm(command) {
      assert.ok(id === 'A' && !hold);
      hold = { refresh: command === 'hold-refresh', partial: command === 'hold-byte', anchors: [] };
    },
    release() {
      assert.ok(id === 'A' && hold && !hold.refresh);
      hold.release = true;
    },
    async report() {
      if (!hold) return {};
      await until(() => hold.delayMs !== undefined);
      const { anchors, delayMs, headersSent, closedBeforeBody, fullBytes, refresh, partial } = hold;
      assert.equal(headersSent, true);
      assert.equal(closedBeforeBody, refresh);
      hold = undefined;
      const report = { anchors, delayMs, headersSent, closedBeforeBody, fullBytes };
      if (partial) report.bytesBeforeHold = 1;
      return report;
    },
  };
}

async function pull(rpc, mode, onSample) {
  assert.equal(id, 'C');
  const requests = [];
  const request = mode === 'control' ? requestBlocks : requestFreshBlocks;
  const fetchPage = async (host, locator, signal) => {
    const row = { host, anchor: locator[0], bytes: 0, cancelled: false, headersReceived: false };
    requests.push(row);
    const observed = {
      host: link.host,
      forPeer(address) {
        const peer = link.forPeer(address);
        return {
          get(options, accept) {
            return peer.get(options, reply => {
              row.headersReceived = reply.statusCode === 200 && !signal?.aborted;
              if (mode === 'byte' && row === requests[0]) {
                // Sample without consuming a chunk on behalf of the client.
                signal.addEventListener('abort', () => {
                  row.bodyStarted = reply.readableDidRead && !reply.complete && !reply.destroyed;
                  onSample(row.bodyStarted);
                }, { once: true });
              }
              accept(reply);
            });
          },
        };
      },
    };
    try {
      // Both clients receive the same signal when the alternate advances.
      const page = await request(observed, host, port, locator, signal);
      row.bytes = page.bytes;
      return page;
    } catch (error) {
      row.cancelled = error instanceof StaleLocatorError && signal?.aborted === true;
      throw error;
    }
  };
  const sync = await recoveryPuller({ rpc, hosts: link.remotes, graceMs, fetchPage })();
  assert.ok(requests.every(row => row.headersReceived));
  if (mode === 'byte') assert.equal(requests[0].bodyStarted, true);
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
      case 'hold-control':
      case 'hold-byte':
      case 'hold-refresh': server.arm(command); break;
      case 'release': server.release(); break;
      case 'byte':
      case 'control': {
        // Height can advance before the puller finishes rebuilding its locator.
        // In the byte trial keep A paused until C samples the open response
        // at the actual supersession event, even on a busy guest.
        assert.ok(id === 'C' && !control);
        const sampled = Promise.withResolvers();
        control = pull(local, command, sampled.resolve);
        if (command === 'byte') {
          assert.equal(await Promise.race([sampled.promise, control]), true,
            'Expected an open partial body when the locator changed');
        }
        await until(async () => await node.rpc('getblockcount') === 8);
        break;
      }
      case 'collect':
        assert.ok(control);
        details = await control;
        control = undefined;
        break;
      case 'refresh':
        details = await pull(local, command);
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
