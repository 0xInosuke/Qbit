// Three guest identities, three sources. A also offers its height-eight
// snapshot on a second port. Both A routes use the same pinned identity.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { loadLink } from '../link.mjs';
import { start } from '../core/test-core.mjs';
import { relayRpc } from '../core/relay-cli.mjs';
import { GENESIS, applyBatch, blockBatch, locatorFor, verifyLab } from '../core/private-relay.mjs';
import { recoveryPuller } from '../core/recovery-relay.mjs';
import { requestFreshBlocks } from '../core/body-refresh.mjs';
import { listenTransport, StaleLocatorError } from '../core/relay-transport.mjs';

const id = hostname().slice(-1);
const link = loadLink('/link');
const live = 4719, snapshot = 4720;
const offline = () => !(Number(readFileSync('/sys/class/net/eth0/flags')) & 1);

function committedCheckpoint() {
  const data = readFileSync('/data/regtest/relay-checkpoints.json');
  const { tip, peers, pending } = JSON.parse(data);
  return { tip, peers, pending, digest: createHash('sha256').update(data).digest('hex') };
}

// Keep B's daemon and relay alive when its isolated guest interface goes down.
async function laggingSource(rpc) {
  let replies;
  const close = await listenTransport({ link, port: live, async serve(locator) {
    const page = await blockBatch(rpc, locator);
    replies?.push({ locator, anchor: page.anchor, blocks: page.blocks.length });
    return page;
  } });
  return {
    close,
    network(down) {
      assert.equal(offline(), !down);
      if (down) replies = [];
      execFileSync('/bin/ip', ['link', 'set', 'eth0', down ? 'down' : 'up']);
      return { offline: offline(), replies };
    },
    async seed(catchingUp) {
      if (catchingUp) replies = [];
      const locator = await locatorFor(rpc);
      const { data, bytes } = await requestFreshBlocks(link, link.remotes[0], catchingUp ? snapshot : live, locator);
      const { accepted, duplicate, staged } = await applyBatch(rpc, locator, data);
      return { anchor: data.anchor, bytes, received: data.blocks.length, accepted, duplicate, staged, replies };
    },
  };
}

async function serve(rpc) {
  const held = [];
  let prefix, atTip, intermediate;
  const delayed = {
    host: link.host,
    createServer: handle => link.createServer((req, res) => {
      if (req.socket.remoteAddress !== link.remotes[1] || held.length >= 2) return handle(req, res);
      // Keep the transport's request checks and original JSON serializer.
      return handle(req, {
        get destroyed() { return res.destroyed; },
        writeHead(status, headers) { res.writeHead(status, headers); },
        end(body) {
          held.push({ res, body });
          res.flushHeaders();
        },
      });
    }),
  };
  const closeLive = await listenTransport({ link: delayed, port: live, serve: ids => blockBatch(rpc, ids) });
  const closeSnapshot = await listenTransport({ link, port: snapshot, serve(ids) {
    // B requests a real page frozen at 28. C still sees the height-8 prefix.
    if (intermediate && ids[0] === intermediate.anchor) return intermediate;
    assert.equal(prefix.tipHeight, 8);
    if (ids.includes(prefix.tip)) return atTip;
    // At 33 the ordinary locator skips the entire snapshot except genesis.
    assert.equal(ids.at(-1), GENESIS);
    return prefix;
  } });
  return {
    async freezeIntermediate() {
      intermediate = await blockBatch(rpc, [await rpc('getblockhash', 16), GENESIS]);
      assert.equal(intermediate.tipHeight, 28);
    },
    async freeze() {
      // Capture both replies before A mines beyond the snapshot.
      prefix = await blockBatch(rpc, [GENESIS]);
      atTip = await blockBatch(rpc, [prefix.tip, GENESIS]);
    },
    release() {
      assert.equal(held.length, 2);
      const [first, retry] = held;
      assert.ok(first.res.destroyed && !first.res.writableEnded);
      assert.ok(!retry.res.destroyed && !retry.res.writableEnded);
      retry.res.end(retry.body);
      return { cancelledBeforeBody: true, retryBytes: Buffer.byteLength(retry.body) };
    },
    async close() {
      assert.equal(held.length, 2);
      await Promise.all([closeLive(), closeSnapshot()]);
    },
  };
}

function receive(rpc, restored = false) {
  const [a, b] = link.remotes;
  const routes = { slow: [a, live], prefix: [a, snapshot], middle: [b, live] };
  const initial = Promise.withResolvers(), retry = Promise.withResolvers();
  const headers = [initial, retry];
  const advanced = Promise.withResolvers();
  const attempts = [];
  let poll, beforeSave;
  const observed = {
    host: link.host,
    forPeer: host => ({
      get(options, accept) {
        return link.forPeer(host).get(options, reply => {
          assert.equal(reply.statusCode, 200);
          accept(reply);
          headers.shift().resolve(reply);
        });
      },
    }),
  };
  const pull = recoveryPuller({
    // Allow the prefix request to finish on a busy emulated guest before
    // the scheduler takes the middle source's locator.
    hosts: Object.keys(routes), graceMs: 5000,
    checkpointDir: '/data/regtest', checkpointScope: JSON.stringify(routes),
    async rpc(method, ...args) {
      const result = await rpc(method, ...args);
      if (poll && method === 'submitblock') {
        poll.submissions++;
        poll.tips?.push((await rpc('getblockchaininfo')).bestblockhash);
      }
      if (method === 'getblockchaininfo' && result.blocks === 16) advanced.resolve();
      return result;
    },
    async fetchPage(source, locator, signal) {
      // An alternate must not advance C until C sees the slow response.
      if (!poll && source === 'prefix') await initial.promise;
      if (!poll && source === 'middle') await retry.promise;
      const row = { source, anchor: locator[0], bytes: 0 };
      const delayed = source === 'slow' && !poll;
      if (delayed) {
        // Height 16 can be visible before the puller finishes updating
        // its locator. Check the retry's cancellation boundary directly.
        row.cancellable = signal !== undefined;
        assert.equal(row.cancellable, attempts.length === 0);
      }
      if (poll?.tips && source !== 'slow') row.locator = locator.slice();
      (poll?.attempts ?? attempts).push(row);
      const [host, port] = routes[source];
      try {
        const page = await requestFreshBlocks(delayed ? observed : link, host, port, locator, signal);
        row.bytes = page.bytes;
        if (poll) row.replyAnchor = page.data.anchor;
        if (beforeSave && source === 'middle') {
          assert.equal(page.data.blocks.length, 0);
          await beforeSave(poll);
        }
        return page;
      } catch (error) {
        row.cancelled = error instanceof StaleLocatorError && signal?.aborted === true;
        throw error;
      }
    },
  });
  // A failed peer can leave a header barrier unresolved. Bound the whole
  // exchange, including time before the transport opens a socket.
  const result = restored ? undefined : Promise.race([pull(), new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Retry trial timed out')), 60_000).unref();
  })]).then(sync => ({ sync, attempts }));
  return {
    async paused() {
      const paused = Promise.all([advanced.promise, retry.promise]);
      const [, reply] = await Promise.race([paused, result.then(() => assert.fail('Early completion'))]);
      assert.ok(!reply.destroyed && !reply.complete && reply.readableDidRead === false && reply.readableLength === 0);
      return { retryBodyPending: true };
    },
    result,
    async poll(trace, interrupt) {
      // Preserve the puller's preferred source and per-source checkpoints.
      await result;
      beforeSave = interrupt;
      poll = { attempts: [], submissions: 0 };
      if (trace) poll.tips = [];
      poll.sync = await pull();
      return poll;
    },
  };
}

async function run() {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  // Only this guest owns the disposable disk. After a hard cut the old
  // daemon's RPC cookie may outlive it and race the new startup probe.
  if (id === 'C' && offline()) rmSync('/data/regtest/.cookie', { force: true });
  const node = await start('/bin/qbitd', '/data');
  const rpc = relayRpc('/data', node.port);
  await verifyLab(rpc);
  const server = id === 'A' ? await serve(rpc) : id === 'B' ? await laggingSource(rpc) : undefined;
  let transfer;
  async function emit(event, details) {
    const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
    const { size: pending } = await node.rpc('getmempoolinfo');
    if (event === 'halt') {
      await server?.close();
      assert.equal(await node.shutdown(), 0);
    }
    console.log('QBIT ' + JSON.stringify({ id, boot, event, height, tip, chainwork, pending, ...details }));
  }
  await emit('ready', { kernel: release(), node: process.version, core: node.version,
    ip: link.host, peers: link.remotes, offline: offline() });
  for await (const command of createInterface({ input: process.stdin, terminal: false })) {
    let details;
    switch (command) {
      case 'mine':
      case 'advance':
      case 'extend': {
        assert.equal(id, 'A');
        const { address } = await node.rpc('decodescript', '0014' + randomBytes(20).toString('hex'));
        if (command !== 'mine') {
          const extend = command === 'extend';
          const anchor = await rpc('getblockhash', extend ? 24 : 33);
          const mined = await node.rpc('generatetoaddress', extend ? 4 : 8, address);
          if (extend) {
            await server.freezeIntermediate();
            mined.push(...await node.rpc('generatetoaddress', 5, address));
          }
          const page = await blockBatch(rpc, [anchor, GENESIS]);
          details = { mined, base: await locatorFor(rpc), bytes: Buffer.byteLength(JSON.stringify(page)) };
        } else {
          details = { mined: await node.rpc('generatetoaddress', 8, address) };
          if (await node.rpc('getblockcount') === 8) await server.freeze();
        }
        break;
      }
      case 'catchup':
      case 'seed': details = await server.seed(command === 'catchup'); break;
      case 'disconnect':
      case 'reconnect': details = server.network(command === 'disconnect'); break;
      case 'pull':
        assert.ok(id === 'C' && !transfer);
        transfer = receive(rpc);
        details = await transfer.paused();
        break;
      case 'release': details = server.release(); break;
      case 'collect': details = await transfer.result; break;
      case 'interrupt': {
        assert.equal(id, 'C');
        const { interruptWrite } = await import('./checkpoint-cut.mjs');
        await transfer.poll(true, poll => interruptWrite(node.rpc, boot, poll));
        throw new Error('Checkpoint write was not interrupted');
      }
      case 'rejoin':
      case 'resume':
        assert.ok(id === 'C' && !transfer && offline());
        transfer = receive(rpc, true);
        execFileSync('/bin/ip', ['link', 'set', 'eth0', 'up']);
        assert.equal(offline(), false);
        details = await transfer.poll(true);
        if (command === 'rejoin') details.checkpoint = committedCheckpoint();
        break;
      case 'idle':
      case 'growth':
      case 'outage':
      case 'steady':
      case 'recovered': details = await transfer.poll(command !== 'idle'); break;
      case 'persist':
      case 'reinspect':
      case 'inspect':
      case 'audit': {
        await verifyLab(rpc);
        const verified = await node.rpc('verifychain', 4, 0);
        const { hash_serialized_3: utxoHash } = await node.rpc('gettxoutsetinfo', 'hash_serialized_3');
        details = { verified, utxoHash, offline: offline() };
        if (command === 'inspect') {
          assert.ok(id === 'C' && !transfer && offline());
          const { inspectCheckpoint } = await import('./checkpoint-cut.mjs');
          details.checkpoint = inspectCheckpoint(await rpc('getblockhash', 33));
        } else if (command === 'persist' || command === 'reinspect') {
          assert.equal(id, 'C');
          assert.equal(details.offline, command === 'reinspect');
          assert.equal(!transfer, details.offline);
          details.checkpoint = committedCheckpoint();
        }
        break;
      }
      case 'halt': return emit(command, { daemonStopped: true });
      default: throw new Error('Unexpected retry command');
    }
    await emit(command, details);
  }
  throw new Error('Closed console');
}

try {
  await run();
  process.exit(0);
} catch (error) {
  console.log('QBIT ' + JSON.stringify({ id, event: 'error', type: error.name, code: error.code }));
  process.exit(1);
}
