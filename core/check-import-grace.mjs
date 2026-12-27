// Compare a delayed reply with a delayed local import of the same page.
// All four native nodes have P2P disabled. Pages pass through memory.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GENESIS, applyBatch, blockBatch, verifyLab } from './private-relay.mjs';
import { recoveryPuller } from './recovery-relay.mjs';
import { relayRpc } from './relay-cli.mjs';
import { start } from './test-core.mjs';

const blocks = 8;
const graceMs = 250;
const delayMs = 2 * graceMs;
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const archive = JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json', import.meta.url)));
const relaySha256 = sha(new URL('recovery-relay.mjs', import.meta.url));
// The historical control runs this driver in a separate checkout.
const original = relaySha256 === archive.source_sha256['core/recovery-relay.mjs'];

async function measure(target, firstPage, alternate, slowReply) {
  const anchors = [];
  let importing = false;
  const pull = recoveryPuller({
    hosts: ['A', 'B'], graceMs,
    async rpc(method, ...args) {
      if (!slowReply && method === 'submitblock' && !importing) {
        importing = true;
        await delay(delayMs);
      }
      return target(method, ...args);
    },
    async fetchPage(host, locator) {
      anchors.push(locator[0]);
      if (host === 'A') {
        assert.deepEqual(locator, [GENESIS]);
        if (slowReply) await delay(delayMs);
      }
      const data = host === 'A' ? firstPage : await blockBatch(alternate, locator);
      return { data, bytes: Buffer.byteLength(JSON.stringify(data)) };
    },
  });
  const { sources, received, accepted, duplicate, bytes } = await pull();
  assert.ok(sources.every(row => row.ok));
  assert.equal(importing, !slowReply);
  const overlap = slowReply || original;
  assert.deepEqual(anchors, [GENESIS, overlap ? GENESIS : firstPage.tip]);
  assert.deepEqual([received, accepted, duplicate], [overlap ? 2 * blocks : blocks, blocks, overlap ? blocks : 0]);
  return { alternateAnchor: anchors[1], received, accepted, duplicate, responseBodyBytes: bytes };
}

async function run(binary) {
  const daemonSha256 = sha(binary);
  assert.equal(daemonSha256, archive.daemon_sha256);
  const work = mkdtempSync(join(tmpdir(), 'qbit-import-'));
  const nodes = [];
  async function open() {
    const dir = mkdtempSync(join(work, 'node-'));
    const node = await start(binary, dir);
    nodes.push(node);
    const rpc = relayRpc(dir, node.port);
    await verifyLab(rpc);
    return rpc;
  }
  try {
    const source = await open();
    const alternate = await open();
    const mine = nodes[0].rpc;
    const { address } = await mine('decodescript', '0014' + randomBytes(20).toString('hex'));
    await mine('generatetoaddress', blocks, address);
    const page = await blockBatch(source, [GENESIS]);
    assert.equal((await applyBatch(alternate, [GENESIS], page)).accepted, blocks);
    const slowReply = await measure(await open(), page, alternate, true);
    const slowImport = await measure(await open(), page, alternate, false);
    if (original) assert.deepEqual(slowImport, slowReply);
    else assert.ok(slowImport.responseBodyBytes < slowReply.responseBodyBytes);
    const digests = new Set();
    for (const { rpc } of nodes) {
      assert.equal(await rpc('verifychain', 4, 0), true);
      const coins = await rpc('gettxoutsetinfo', 'hash_serialized_3');
      assert.deepEqual([coins.height, coins.bestblock], [blocks, page.tip]);
      assert.match(coins.hash_serialized_3, /^[0-9a-f]{64}$/);
      digests.add(coins.hash_serialized_3);
    }
    assert.equal(digests.size, 1);
    return {
      daemonSha256, relaySha256, driverSha256: sha(new URL(import.meta.url)),
      processes: nodes.length, blocks, graceMs, delayMs, tip: page.tip, utxoHash: [...digests][0],
      slowReply, slowImport,
    };
  } finally {
    const exits = await Promise.allSettled(nodes.map(node => node.shutdown()));
    assert.ok(exits.every(exit => exit.status === 'fulfilled' && exit.value === 0));
    rmSync(work, { recursive: true, force: true });
  }
}

assert.equal(process.argv.length, 3, 'Supply the pinned offline lab binary');
const report = await run(resolve(process.argv[2]));
console.log(JSON.stringify({ ...report, stopped: true, completedUTC: new Date().toISOString() }, null, 2));
