// Loopback by default. Private peers can opt into pinned mutual TLS. No wallet keys.
import { once } from 'node:events';
import { closeSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Mempool, MAX_POOL_ENTRIES, MAX_POOL_WIRE_BYTES } from './mempool.mjs';
import { buildDelta, fetchDelta } from './sync.mjs';
import { loadLink, privateIP } from './link.mjs';
import { Chain, formatAmount } from './chain.mjs';
import { loadChain, MAX_LEDGER_BYTES, readJsonFile, saveChain, savePublicJson } from './store.mjs';

const HOST = '127.0.0.1';
const CONNECT_MS = 5000;
const help = `Qbit 0.6 · Private testnet node
node peer.mjs --file <ledger-file> [--port <port>] [--init] [--pull <port-or-private-IPv4:port>] [--delta] [--follow] [--mine <address>] [--pool] [--relay] [--tx <signed-transaction-file>] [--link <directory>]
--init     Create a ledger without overwriting an existing file. Omit when opening a ledger.
--port     Listen on this port (default 0 lets the OS choose). Binds to 127.0.0.1 by default.
--pull     Specify up to 4 sources. With multiple private peers, use a configured IPv4:port.
--delta    With --pull, request blocks after the common ancestor. Fall back to the full ledger on HTTP 404.
--follow   Repeat --pull every 5 seconds. Keep the local ledger if a peer goes offline.
--mine     Mine one block for the given test address after the initial sync.
--tx       Add an offline-signed transaction. May be repeated. Requires --pool or --mine.
--pool     Save the mempool in a .pending file next to the ledger and revalidate it on restart.
--relay    With --pool, serve pending transactions to synced peers and request them during ledger sync.
--link     Use private mutual TLS with pinned peer addresses and certificates.
GET /status for status · GET /blocks for the ledger · GET /sync?have=… for deltas · Ctrl+C to stop`;

function portNumber(value, allowZero) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,4})$/.test(value) ||
      Number(value) > 65535 || (!allowZero && Number(value) === 0)) {
    throw new Error('Specify a valid decimal port number');
  }
  return Number(value);
}

// Resolve every destination against a local allowlist before the first request.
// Bare port numbers always mean loopback or the only pinned peer in a pair.
export function resolveSources(inputs, link, listenPort) {
  if (inputs.length > 4) throw new Error('--pull accepts at most 4 sources');
  const used = new Set();
  return inputs.map(input => {
    const split = input.split(':');
    const port = portNumber(split.at(-1), false);
    let route = null;
    if (!link) {
      if (split.length !== 1) throw new Error('Configure --link before specifying a private address');
      if (port === listenPort) throw new Error('Cannot sync from this node itself');
    } else {
      if (split.length === 1 && !link.remote) throw new Error('Specify a private IP:port when using multiple peers');
      const ip = split.length === 1 ? link.remote : split[0];
      if (split.length > 2 || !privateIP(ip)) throw new Error('Specify a valid private IPv4 address and port');
      route = link.forPeer(ip);
    }
    const endpoint = (route?.remote ?? HOST) + ':' + port;
    if (used.has(endpoint)) throw new Error('Duplicate sync source');
    used.add(endpoint);
    return { port, link:route, endpoint };
  });
}

// The caller supplies a fixed local route. Reject redirects, compressed bodies
// and oversized streams before parsing. Cancellation also stops slow readers.
async function requestJson(port, link, path, signal, limit = MAX_LEDGER_BYTES) {
  const remote = portNumber(String(port), false);
  const timeout = AbortSignal.timeout(link ? 30000 : 5000);
  const response = await new Promise((accept, reject) => {
    const options = { port: remote, path, signal: signal ? AbortSignal.any([timeout, signal]) : timeout };
    const request = link ? link.get(options, accept) : get({ ...options, host: HOST, agent: false }, accept);
    request.on('error', reject);
    // A powered-off peer can leave the TCP handshake pending. Bound just that
    // stage without shrinking the TLS and ledger transfer budget for live VMs.
    if (link) request.once('socket', socket => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => {
        const err = new Error('Private TCP connection timed out');
        err.code = 'ETIMEDOUT';
        request.destroy(err);
      }, CONNECT_MS);
      const clear = () => clearTimeout(timer);
      socket.once('connect', clear);
      request.once('close', clear);
    });
  });
  try {
    if (response.statusCode !== 200) {
      const error = new Error('Peer did not return valid JSON. HTTP ' + response.statusCode);
      error.statusCode = response.statusCode;
      throw error;
    }
    if (response.headers['content-type']?.split(';')[0] !== 'application/json' ||
        (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
      throw new Error('Peer did not return valid JSON');
    }
    const tooLarge = () => new Error(limit === MAX_LEDGER_BYTES ? 'Peer ledger exceeds 16 MiB' : 'Mempool data too large');
    if (Number(response.headers['content-length']) > limit) throw tooLarge();
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > limit) throw tooLarge();
      chunks.push(chunk);
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(json);
  } finally {
    response.destroy();
  }
}

export async function fetchChain(port, link = null) {
  return Chain.fromSnapshot(await requestJson(port, link, '/blocks'));
}

// Launch bounded independent pulls. Completion order must not decide a tie.
// Keep only the current best verified chain instead of caching every candidate.
export async function chooseChain(local, sources, delta, signal) {
  let best = local;
  let bestIndex = -1;
  const reports = await Promise.all(sources.map(async ({port, link, endpoint}, index) => {
    let mode, receivedBlocks;
    async function request(path) {
      const data = await requestJson(port, link, path, signal);
      mode = path === '/blocks' ? 'full' : 'delta';
      receivedBlocks = mode === 'full' ? data?.length : data?.blocks?.length;
      return data;
    }
    try {
      signal.throwIfAborted();
      const candidate = delta ? await fetchDelta(local, request) :
        Chain.fromSnapshot(await request('/blocks'));
      const work = candidate.work;
      if (work > best.work || (work === best.work && index < bestIndex)) {
        bestIndex = index;
        best = candidate;
      }
      return { endpoint, ok:true, mode, receivedBlocks, tip:candidate.tip,
        height:candidate.height, work:String(work) };
    } catch (error) {
      signal.throwIfAborted();
      if (sources.length > 1) console.error('Skipping unavailable sync source', endpoint, error.message);
      return { endpoint, ok:false, reason:failureReason(error) };
    }
  }));
  signal.throwIfAborted();
  const valid = reports.filter(row => row.ok);
  const modes = new Set(valid.map(row => row.mode));
  const stats = {
    mode: modes.size > 1 ? 'mixed' : valid[0]?.mode ?? 'none',
    receivedBlocks: valid.reduce((sum, row) => sum + row.receivedBlocks, 0),
    validSources: valid.length, failedSources: reports.length - valid.length,
    sources: reports,
  };
  if (sources.length && !valid.length) {
    const error = new Error('No available source passed validation');
    error.stats = stats;
    throw error;
  }
  return {
    best, stats,
    matching: sources.filter((_, i) => reports[i].ok && reports[i].tip === best.tip),
  };
}

function failureReason(error) {
  if (error.code === 'ETIMEDOUT') return 'connect-timeout';
  if (error.code === 'ABORT_ERR') return 'request-timeout';
  if (['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EADDRNOTAVAIL'].includes(error.code)) {
    return 'unreachable';
  }
  if (error.statusCode) return 'http-error';
  return 'failed';
}

// Only pull unconfirmed payments from sources whose locally verified tip
// matches our selected branch. The sender rejects a stale tip in the meantime.
async function pullPending(pool, chain, sources, signal, stats) {
  stats.relayAdded = 0;
  stats.relaySkipped = 0;
  stats.relayFailures = 0;
  for (const { port, link } of sources) {
    signal.throwIfAborted();
    try {
      const entries = await requestJson(port, link, '/pending?tip=' + chain.tip, signal, MAX_POOL_WIRE_BYTES);
      signal.throwIfAborted();
      const result = pool.merge(chain, entries);
      stats.relayAdded += result.added;
      stats.relaySkipped += result.skipped;
    } catch (error) {
      signal.throwIfAborted();
      stats.relayFailures++;
      if (error.statusCode !== 404) console.error('Mempool sync incomplete.', error.message);
    }
  }
}

// Acquire only for the local commit. Recheck the expected tip inside the lock
// so a slower download cannot overwrite a newer writer's work.
export function persist(file, candidate, expectedTip) {
  const lock = file + '.lock';
  const fd = openSync(lock, 'wx', 0o600);
  try {
    if (expectedTip === null) {
      if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('Refusing to overwrite an existing ledger');
    } else if (loadChain(file).tip !== expectedTip) {
      throw new Error('Another process changed the ledger. Reload it before continuing.');
    }
    saveChain(file, candidate);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

async function run() {
  const { values } = parseArgs({ options: {
    file: { type: 'string' }, init: { type: 'boolean' },
    port: { type: 'string', default: '0' }, pull: { type: 'string', multiple: true },
    delta: { type: 'boolean' }, relay: { type: 'boolean' },
    link: { type: 'string' }, pool: { type: 'boolean' },
    tx: { type: 'string', multiple: true }, follow: { type: 'boolean' }, mine: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(help);
  if (!values.file) throw new Error('Specify the ledger path with --file or use --help for instructions');
  const file = resolve(values.file);
  const port = portNumber(values.port, true);
  const link = values.link === undefined ? null : loadLink(values.link);
  const sources = resolveSources(values.pull ?? [], link, port);
  if ((values.follow || values.delta) && !sources.length) throw new Error('--follow and --delta require a --pull source');
  if (values.relay && !values.pool) throw new Error('--relay requires --pool');
  if (values.tx && !values.mine && !values.pool) throw new Error('--tx requires --mine or --pool');
  const host = link?.host ?? HOST;
  if (values.init && lstatSync(file, { throwIfNoEntry: false })) {
    throw new Error('Refusing to overwrite an existing ledger');
  }

  let chain = values.init ? new Chain() : loadChain(file);
  const expected = values.init ? null : chain.tip;
  const cancel = new AbortController();
  const { signal } = cancel;
  const pull = () => chooseChain(chain, sources, values.delta, signal);
  const pool = new Mempool();
  const poolFile = file + '.pending';
  if (values.pool && lstatSync(poolFile, { throwIfNoEntry: false })) {
    if (values.init) throw new Error('Refusing to overwrite an existing mempool file');
    const cached = readJsonFile(poolFile, MAX_POOL_WIRE_BYTES);
    if (cached?.format !== 'qbit-mempool-v1' || !Array.isArray(cached.entries) || cached.entries.length > MAX_POOL_ENTRIES) {
      throw new Error('Invalid mempool file');
    }
    const { skipped } = pool.merge(chain, cached.entries);
    if (skipped) console.error('Discarded invalid cached transactions', skipped);
  }
  const initial = await pull();
  let sync = initial.stats;
  if (initial.best !== chain) {
    if (values.pool) sync.reorg = pool.reorganize(chain, initial.best);
    chain = initial.best;
  }
  for (const path of values.tx ?? []) pool.add(chain, readJsonFile(path, 1_000_000));
  if (values.relay) await pullPending(pool, chain, initial.matching, signal, sync);
  if (values.mine !== undefined) {
    const batch = pool.select(chain);
    if (!values.pool && batch.length !== pool.size) throw new Error('Transactions exceed the capacity of one block. Use --pool.');
    chain.mine(values.mine, batch);
    pool.reconcile(chain);
  }
  const savePool = () => {
    if (values.pool) savePublicJson(poolFile, { format: 'qbit-mempool-v1', entries: pool.snapshot() });
  };

  const status = () => ({
    pid: process.pid, port: server.address().port, height: chain.height,
    work: String(chain.work), nextBits: chain.nextBits, pending: pool.size,
    tip: chain.tip, supply: formatAmount(chain.supply), sync, relay: !!values.relay,
  });
  const handle = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.headers.host !== host + ':' + req.socket.localPort || req.headers.origin) {
      res.writeHead(403).end('{}');
    } else if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end('{}');
    } else if (req.url === '/status') {
      res.end(JSON.stringify(status()));
    } else if (req.url === '/blocks') {
      res.end(JSON.stringify(chain.snapshot()));
    } else if (req.url.startsWith('/sync?have=')) {
      try {
        const delta = buildDelta(chain, req.url.slice('/sync?have='.length));
        res.end(JSON.stringify(delta));
      } catch {
        res.writeHead(400).end('{}');
      }
    } else if (values.relay && req.url.startsWith('/pending?tip=')) {
      if (req.url.slice('/pending?tip='.length) !== chain.tip) res.writeHead(409).end('{}');
      else res.end(JSON.stringify(pool.snapshot()));
    } else {
      res.writeHead(404).end('{}');
    }
  };
  const server = link ? link.createServer(handle) : createServer(handle);
  server.listen(port, host);
  await once(server, 'listening');
  try {
    if (chain.tip !== expected) persist(file, chain, expected);
    savePool();
  } catch (err) {
    server.close();
    throw err;
  }
  console.log(JSON.stringify(status()));

  function flushPool() {
    try { savePool(); }
    catch (error) { console.error('Failed to write the mempool cache.', error.message); }
  }

  let timer;
  let stopping = false;
  async function refresh() {
    try {
      const { best, matching, stats } = await pull();
      if (stopping) return;
      const changed = best !== chain;
      if (changed) {
        persist(file, best, chain.tip);
        const previous = chain;
        chain = best;
        if (values.pool) stats.reorg = pool.reorganize(previous, chain);
      }
      sync = stats;
      // Persist reorg recovery before any optional, potentially slow relay.
      if (changed) flushPool();
      if (values.relay) {
        await pullPending(pool, chain, matching, signal, stats);
        if (stats.relayAdded) flushPool();
      }
      if (changed || stats.relayAdded) console.log(JSON.stringify(status()));
    } catch (err) {
      if (!stopping && err.stats) sync = err.stats;
      if (!stopping) console.error('Sync incomplete. Keeping the local state.', err.message);
    } finally {
      if (!stopping) timer = setTimeout(refresh, 5000);
    }
  }
  if (values.follow) timer = setTimeout(refresh, 5000);
  function stop() {
    stopping = true;
    cancel.abort();
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) {
  run().catch(error => {
    console.error('Node startup failed.', error.message);
    process.exitCode = 1;
  });
}
