// Private native block exchange. link.mjs pins both endpoints and TLS identities.
// No user-supplied URLs, forwarded credentials, wallet operations or RPC methods.
import { once } from 'node:events';
import { privateIP } from '../link.mjs';

export const MAX_REPLY = 9 * 1024 * 1024;
const PREFIX = '/qbit/v1/blocks?locator=';
const TIP = '/qbit/v1/tip';
const validTip = id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
const CONNECT_MS = 5000;
const TOTAL_MS = 60000;

function endpoint(host, port) {
  if (!privateIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid private relay endpoint');
  }
  return host + ':' + port;
}

function validLocator(hashes) {
  return Array.isArray(hashes) && hashes.length >= 1 && hashes.length <= 64 &&
    new Set(hashes).size === hashes.length &&
    Array.from(hashes).every(validTip);
}

function parseRequest(req, authority) {
  if (req.method !== 'GET' || req.httpVersion !== '1.1' || req.headers.host !== authority ||
      req.headersDistinct.host?.length !== 1 ||
      req.url.length > PREFIX.length + 64 * 65 - 1) return;
  // The client sends only Host and Connection. Disallow body framing, upgrades
  // and proxy headers even on an otherwise valid authenticated connection.
  if (Object.keys(req.headers).some(name => name !== 'host' && name !== 'connection') ||
      (req.headers.connection ?? 'close').toLowerCase() !== 'close') return;
  if (req.url === TIP) return TIP;
  if (!req.url.startsWith(PREFIX)) return;
  const hashes = req.url.slice(PREFIX.length).split(',');
  if (validLocator(hashes)) return hashes;
}

function reply(res, status, body = '{"error":"Block request failed"}') {
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), 'Connection': 'close', 'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function listenTransport({link, port, serve, serveTip}) {
  const authority = endpoint(link.host, port);
  if (typeof serve !== 'function') throw new Error('A block source is required');
  let active = 0;
  const sockets = new Set();
  const deadlines = new WeakMap();
  const server = link.createServer(async (req, res) => {
    clearTimeout(deadlines.get(req.socket));
    const hashes = parseRequest(req, authority);
    if (!hashes || (hashes === TIP && !serveTip)) return reply(res, 400);
    if (active >= 4) return reply(res, 503);
    active++;
    try {
      if (hashes === TIP) {
        const id = await serveTip();
        if (!validTip(id)) return reply(res, 503);
        return reply(res, 200, JSON.stringify(id));
      }
      const body = JSON.stringify(await serve(hashes));
      if (Buffer.byteLength(body) > MAX_REPLY) return reply(res, 413);
      reply(res, 200, body);
    } catch {
      reply(res, 503);
    } finally {
      active--;
    }
  });
  server.maxConnections = 12;
  server.maxRequestsPerSocket = 1;
  server.requestTimeout = server.headersTimeout = CONNECT_MS;
  server.timeout = TOTAL_MS;
  // The HTTP connection tracker does not see unfinished TLS handshakes.
  // Keep the raw sockets so close() never waits for an unauthenticated peer.
  server.prependListener('connection', socket => {
    sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), TOTAL_MS + CONNECT_MS);
    socket.once('close', () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
  });
  server.on('secureConnection', socket => {
    const timer = setTimeout(() => socket.destroy(), CONNECT_MS);
    deadlines.set(socket, timer);
    socket.once('close', () => clearTimeout(timer));
  });
  server.on('checkContinue', (_req, res) => reply(res, 417));
  try {
    server.listen({host: link.host, port, exclusive: true});
    await once(server, 'listening');
  } catch {
    throw new Error('Unable to bind private block relay');
  }
  return async function close() {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
    });
  };
}

// A superseded locator is retryable only before any response headers arrive.
// Once the body starts, finish reading it and account for every block.
export class StaleLocatorError extends Error {
  constructor() {
    super('Private block locator superseded');
  }
}

export async function requestBlocks(link, host, port, locator, superseded) {
  if (!validLocator(locator)) throw new Error('Invalid private block request');
  return request(link, host, port, PREFIX + locator.join(','), MAX_REPLY, superseded);
}

export async function requestTip(link, host, port, superseded) {
  const reply = await request(link, host, port, TIP, 66, superseded);
  if (!validTip(reply.data)) throw new Error('Invalid private tip');
  return reply;
}

async function request(link, host, port, path, limit, superseded) {
  endpoint(host, port);
  if (!privateIP(link.host) || link.host === host) {
    throw new Error('Invalid private block request');
  }
  if (superseded?.aborted) throw new StaleLocatorError();
  const controller = new AbortController();
  const refresh = () => controller.abort(new StaleLocatorError());
  superseded?.addEventListener('abort', refresh, {once:true});
  let response;
  const abort = () => {
    controller.abort();
    response?.destroy();
  };
  const connect = setTimeout(abort, CONNECT_MS);
  const total = setTimeout(abort, path === TIP ? CONNECT_MS : TOTAL_MS);
  try {
    response = await new Promise((resolve, reject) => {
      const request = link.forPeer(host).get({port, path, signal:controller.signal}, reply => {
        superseded?.removeEventListener('abort', refresh);
        if (controller.signal.aborted) {
          reply.destroy();
          reject(controller.signal.reason);
        } else {
          resolve(reply);
        }
      });
      request.on('error', error => {
        // A later locator change must not turn an earlier peer error into a retry.
        superseded?.removeEventListener('abort', refresh);
        reject(error);
      });
      request.once('socket', socket => {
        if (!socket.connecting) clearTimeout(connect);
        else socket.once('connect', () => clearTimeout(connect));
      });
    });
    clearTimeout(connect);
    const h = response.headers;
    const length = h['content-length'];
    if (response.statusCode !== 200 || !['application/json', 'application/json; charset=utf-8'].includes(h['content-type']) ||
        (h['content-encoding'] ?? 'identity') !== 'identity' || h['transfer-encoding'] !== undefined ||
        !/^[1-9][0-9]{0,6}$/.test(length) || Number(length) > limit) throw new Error();
    const body = Buffer.alloc(Number(length));
    let bytes = 0;
    for await (const chunk of response) {
      if (bytes + chunk.length > body.length) throw new Error();
      bytes += chunk.copy(body, bytes);
    }
    if (controller.signal.aborted || !response.complete || bytes !== body.length) throw new Error();
    const data = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(body));
    return {data, bytes};
  } catch {
    response?.destroy();
    if (controller.signal.reason instanceof StaleLocatorError) throw controller.signal.reason;
    throw new Error(controller.signal.aborted ? 'Private block request timed out' : 'Private block request failed');
  } finally {
    superseded?.removeEventListener('abort', refresh);
    clearTimeout(connect);
    clearTimeout(total);
  }
}
