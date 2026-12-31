// Trace complete pages before native validation and count submissions independently.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { start } from '../core/test-core.mjs';
import { relayRpc } from '../core/relay-cli.mjs';
import { blockBatch, locatorFor, verifyLab } from '../core/private-relay.mjs';
import { recoveryPuller } from '../core/recovery-relay.mjs';
import { listenTransport, requestBlocks, requestTip } from '../core/relay-transport.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const link = loadLink('/link');
const port = 4719;
const offline = () => !(Number(readFileSync('/sys/class/net/eth0/flags')) & 1);
const sha = bytes => createHash('sha256').update(bytes).digest();
function sequence(blocks) {
  const headers = blocks.map(hex => sha(sha(Buffer.from(hex.slice(0, 160), 'hex'))).reverse());
  return sha(Buffer.concat(headers)).toString('hex');
}

async function run() {
  const node = await start('/bin/qbitd', '/data');
  const rpc = relayRpc('/data', node.port);
  await verifyLab(rpc);
  const stop = await listenTransport({ link, port, serve: ids => blockBatch(rpc, ids),
    serveTip: async () => (await rpc('getblockchaininfo')).bestblockhash });
  const pages = [], submitted = [];
  // B pulls only from A. C uses both peers across its shutdown.
  const pull = recoveryPuller({
    hosts: id === 'B' ? link.remotes.slice(0, 1) : link.remotes,
    checkpointDir: '/data/regtest', checkpointScope: JSON.stringify([link.host, port]),
    rpc(method, ...args) {
      if (method === 'submitblock') submitted.push(args[0]);
      return rpc(method, ...args);
    },
    fetchTip: (host, signal) => requestTip(link, host, port, signal),
    async fetchPage(host, locator, signal) {
      const page = await requestBlocks(link, host, port, locator, signal);
      const { anchor, anchorHeight, tip, blocks } = page.data;
      pages.push({ host, locator, bytes: page.bytes, anchor, anchorHeight, tip,
        count: blocks.length, sequence: sequence(blocks) });
      return page;
    },
  });
  async function emit(event, details) {
    const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
    const { size: pending } = await node.rpc('getmempoolinfo');
    if (event === 'halt') {
      await stop();
      assert.equal(await node.shutdown(), 0);
    }
    console.log('QBIT ' + JSON.stringify({ id, boot, event, height, tip, chainwork, pending,
      offline: offline(), ...details }));
  }

  await emit('ready', { node: process.version, core: node.version, ip: link.host, peers: link.remotes });
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    let details;
    switch (command) {
      case 'seed':
      case 'advance':
      case 'extend': {
        assert.equal(id, 'A');
        const count = { seed: 16, advance: 12, extend: 213 }[command];
        const { address } = await node.rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
        details = { mined: await node.rpc('generatetoaddress', count, address) };
        break;
      }
      case 'disconnect':
      case 'reconnect':
        assert.equal(offline(), command === 'reconnect');
        execFileSync('/bin/ip', ['link', 'set', 'eth0', offline() ? 'up' : 'down']);
        break;
      case 'pull': {
        assert.notEqual(id, 'A');
        assert.ok(!offline());
        const sync = await pull();
        details = { sync, pages: pages.splice(0), submissions: submitted.length,
          sequence: sequence(submitted.splice(0)) };
        break;
      }
      case 'audit': {
        await verifyLab(rpc);
        const verified = await node.rpc('verifychain', 4, 0);
        const { hash_serialized_3: utxoHash } = await node.rpc('gettxoutsetinfo', 'hash_serialized_3');
        details = { verified, utxoHash, sparse: await locatorFor(rpc) };
        if (id === 'C') {
          const { peers, tip } = JSON.parse(readFileSync('/data/regtest/relay-checkpoints.json'));
          details.checkpoint = { peers, tip };
        }
        break;
      }
      case 'halt': return emit(command, { daemonStopped: true });
      default: throw new Error('Unknown guest command');
    }
    await emit(command, details);
  }
  throw new Error('Closed console');
}

run().then(() => process.exit(0), error => {
  console.log('QBIT ' + JSON.stringify({ id, event: 'error', type: error.name, code: error.code }));
  process.exit(1);
});
