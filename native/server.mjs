// The browser can request public views only. It never supplies RPC parameters.
import { loadViewerAssets, serveViewer } from '../shared/viewer-http.mjs';
import { parseOptions, validInterval, validPort } from '../shared/viewer-options.mjs';
import { NativeIndex } from './index.mjs';
import { receipt } from './receipt.mjs';
import { createReader } from './rpc.mjs';

function parseQuery(raw) {
  if (raw.length > 640 || !/^\/api(?:\?[^#]*)?$/.test(raw)) return;
  try {
    decodeURIComponent(raw);
  } catch {
    return;
  }

  const args = {};
  for (const [key, value] of new URLSearchParams(raw.slice(4))) {
    if (Object.hasOwn(args, key)) return;
    switch (key) {
      case 'list':
        if (!['blocks', 'transactions'].includes(value)) return;
        break;
      case 'page':
        if (!/^[1-9]\d{0,6}$/.test(value)) return;
        break;
      case 'q':
        if (!value.trim() || value.length > 128 || /[\x00-\x1f\x7f]/.test(value)) return;
        break;
      case 'vout':
        if (!/^(0|[1-9]\d{0,9})$/.test(value) || Number(value) > 0xffffffff) return;
        args.vout = Number(value);
        continue;
      default:
        return;
    }
    args[key] = value;
  }
  if ((args.list && args.q) || (args.page && !args.list && !args.q)) return;
  if (args.vout !== undefined && (args.page || !/^[0-9a-f]{64}$/i.test(args.q))) return;
  return args;
}

export async function startExplorer({ rpc, port = 4848 }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid explorer port');
  const index = new NativeIndex(rpc);
  const files = loadViewerAssets(import.meta.url);

  return serveViewer({ port, files, maxConnections: 32 }, async (req, { json, fail }) => {
    if (req.url !== '/api' && !req.url.startsWith('/api?')) return fail(404, 'Not found');
    const query = parseQuery(req.url);
    if (!query) return fail(400, 'Invalid explorer query');

    try {
      await index.refresh();
    } catch {
      // A failed refresh leaves the last complete snapshot marked stale.
    }
    try {
      const data = query.vout === undefined ? index.view(query) : receipt(index, query.q, query.vout);
      json(200, data);
    } catch {
      fail(503, 'No complete snapshot is available');
    }
  });
}

export function options(args, demo = false) {
  const names = demo ? ['binary', 'seconds', 'port'] : ['datadir', 'rpcport', 'port'];
  const { port = '4848', rpcport, datadir, seconds = '15', binary } = parseOptions(args, names, 'Duplicate argument');
  if (!validPort(port)) throw new Error('Invalid HTTP port');
  if (demo) {
    if (!binary || !validInterval(seconds)) throw new Error('Invalid demo options');
    return { binary, port: Number(port), seconds: Number(seconds) };
  }
  if (!datadir || !validPort(rpcport) || rpcport === port) throw new Error('Expected separate local ports');
  return { datadir, port: Number(port), rpcport: Number(rpcport) };
}

if (import.meta.main) {
  try {
    const { datadir, rpcport, port } = options(process.argv.slice(2));
    const app = await startExplorer({ rpc: createReader({ datadir, port: rpcport }), port });
    console.log('Qbit private explorer at ' + app.url);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close());
  } catch {
    console.error('Cannot start. Use node native/server.mjs --datadir /absolute/private/dir --rpcport PORT [--port 4848]');
    process.exitCode = 1;
  }
}
