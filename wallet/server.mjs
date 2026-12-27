// Each launch uses a separate loopback origin and a random capability.
// The private link fragment stays client-side. No browser URL reaches Core.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isWalletName, networkDebugEnabled } from '../shared/rpc-transport.mjs';
import { loadViewerAssets, serveViewer } from '../shared/viewer-http.mjs';
import { parseOptions, validInterval, validPort } from '../shared/viewer-options.mjs';
import { createReceiveReader, createWalletReader } from './rpc.mjs';
import { parseRequest, readReceive } from './receive.mjs';
import { pinRequest } from './requests.mjs';
import { readWallet } from './snapshot.mjs';

export function quiet() {
  if (networkDebugEnabled()) throw new Error('Disable network diagnostics');
}

function authorized(req, expected) {
  const values = req.headersDistinct.authorization;
  if (values?.length !== 1) return false;
  const supplied = Buffer.from(values[0]);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function createSnapshots({ rpc, wallet, receive, root }) {
  // Pin primitive values before the first await. A different destination
  // requires a new session and a successful initial verification.
  const saved = receive !== undefined && receive.expectedSats === undefined && root !== undefined;
  if (receive && root !== undefined) ({ wallet, receive } = pinRequest(wallet, root, receive));
  const target = receive === undefined ? null : [receive.address, receive.expectedSats];

  async function read() {
    if (!target) return readWallet(rpc, wallet);
    const view = await readReceive(rpc, wallet, ...target);
    if (saved) view.receive.saved = true;
    return view;
  }

  let last = target ? await read() : undefined;
  let inflight;

  async function refresh() {
    try {
      last = await read();
      return last;
    } catch {
      if (!last) return null;
      // A stale snapshot cannot establish a lock state or receiving address.
      const { receive: discard, ...previous } = last;
      if (target) previous.receipts = [];
      return { ...previous, walletLocked: null, stale: true };
    }
  }

  function current() {
    return inflight ??= refresh().finally(() => { inflight = undefined; });
  }

  async function close() {
    await inflight;
    last = undefined;
  }

  return { current, close };
}

export async function startWallet({ rpc, wallet, port = 0, receive, root }) {
  quiet();
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid wallet port');
  const files = loadViewerAssets(import.meta.url);
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const snapshots = await createSnapshots({ rpc, wallet, receive, root });

  const server = await serveViewer({
    port,
    files,
    maxConnections: 16,
    bodyless: true,
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin' },
  }, async (req, { json, fail }) => {
    if (req.url !== '/api') return fail(404, 'Not found');
    if (!authorized(req, expected)) return fail(401, 'Open the current private link from the terminal');
    const data = await snapshots.current();
    if (!data) return fail(503, 'Wallet unavailable');
    json(200, data);
  });

  let closing;
  function close() {
    return closing ??= Promise.all([server.close(), snapshots.close()]).then(() => {
      expected.fill(0);
    });
  }

  return { url: server.url, link: server.url + '/#session=' + token, close };
}

function receivingTarget({ request, receive, amount }) {
  if (request !== undefined) {
    if (receive !== undefined || amount !== undefined || !/^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(request)) {
      throw new Error('Invalid saved request');
    }
    return { address: request };
  }
  if (receive !== undefined || amount !== undefined) return parseRequest(receive, amount);
}

export function options(args, demo = false) {
  const names = demo ? ['binary', 'port', 'seconds'] :
    ['datadir', 'rpcport', 'wallet', 'port', 'receive', 'amount', 'request'];
  const values = parseOptions(args, names, 'Invalid wallet options');
  const { binary, port, seconds = '30', datadir, rpcport, wallet: name } = values;
  if (port !== undefined && !validPort(port)) throw new Error('Invalid wallet options');
  const http = Number(port ?? 0);
  if (demo) {
    if (!binary || !validInterval(seconds)) throw new Error('Invalid demo');
    return { port: http, binary, seconds: Number(seconds) };
  }
  if (!datadir || !validPort(rpcport) || port === rpcport || !isWalletName(name)) {
    throw new Error('Invalid local reader options');
  }

  const result = { port: http, reader: { datadir, port: Number(rpcport), name } };
  const target = receivingTarget(values);
  if (target) result.receive = target;
  return result;
}

export async function terminal(start, usage) {
  try {
    quiet();
    const task = start();
    const stop = () => task.then(app => app.close()).catch(() => { process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    const app = await task;
    console.log('Open this private read-only wallet link locally. Do not share it or save the terminal output.');
    console.log(app.link);
    console.log('Press Ctrl+C to stop this session.');
  } catch {
    console.error(usage);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await terminal(() => {
    const { reader, port, receive } = options(process.argv.slice(2));
    const channel = receive ? createReceiveReader({ ...reader, address: receive.address }) : createWalletReader(reader);
    return startWallet({ ...channel, port, receive, root: reader.datadir });
  }, 'Check the running node, wallet and receiving request. Use node wallet/server.mjs ' +
    '--datadir /absolute/private/path --rpcport PORT --wallet NAME [--port PORT] ' +
    '[--request ADDRESS | --receive ADDRESS --amount QBIT]');
}
