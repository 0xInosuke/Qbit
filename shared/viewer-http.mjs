// Serve only the four bundled assets and a viewer-specific read-only API.
// The request target is never used as a filesystem path.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const HOST = '127.0.0.1';
const ASSETS = [
  ['/', 'index.html', 'text/html'],
  ['/style.css', 'style.css', 'text/css'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/favicon.svg', 'favicon.svg', 'image/svg+xml'],
];
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; " +
    "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
};

function isLocal(req, address) {
  const { host, origin, 'sec-fetch-site': site } = req.headersDistinct;
  return req.socket.remoteAddress === HOST && host?.length === 1 && host[0] === address &&
    (!origin || (origin.length === 1 && origin[0] === 'http://' + address)) &&
    (!site || (site.length === 1 && ['none', 'same-origin'].includes(site[0])));
}

function hasBody(req) {
  const headers = req.headersDistinct;
  const length = headers['content-length']?.[0];
  return headers['transfer-encoding'] || (length && length !== '0');
}

function replies(res, headers) {
  function send(status, type, body) {
    if (res.destroyed) return;
    res.writeHead(status, { ...headers, 'Content-Type': type + '; charset=utf-8' });
    res.end(body);
  }

  const json = (status, data) => send(status, 'application/json', JSON.stringify(data));
  const fail = (status, error) => json(status, { error });
  return { send, json, fail };
}

export function loadViewerAssets(moduleUrl) {
  const publicDir = new URL('./public/', moduleUrl);
  return new Map(ASSETS.map(([route, name, type]) => [
    route, { type, data: readFileSync(new URL(name, publicDir)) },
  ]));
}

export async function serveViewer({ port, files, maxConnections, bodyless = false, headers }, api) {
  const responseHeaders = { ...HEADERS, ...headers };
  let address;
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, async (req, res) => {
    const { send, json, fail } = replies(res, responseHeaders);
    if (!isLocal(req, address)) return fail(403, 'Local requests only');
    if (req.method !== 'GET' || (bodyless && hasBody(req))) {
      return fail(405, bodyless ? 'Only bodyless GET is available' : 'Only GET is available');
    }
    const file = files.get(req.url);
    if (file) return send(200, file.type, file.data);
    await api(req, { json, fail });
  });

  server.maxConnections = maxConnections;
  server.listen({ host: HOST, port, exclusive: true });
  await once(server, 'listening');
  address = HOST + ':' + server.address().port;

  let closing;
  function close() {
    return closing ??= new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  return { url: 'http://' + address, close };
}
