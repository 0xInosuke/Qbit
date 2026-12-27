// Both viewers talk to a local regtest daemon. Only their private adapters
// receive this transport. They also validate arguments and lookup permissions.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { debuglog } from 'node:util';

const NODE = {
  label: 'Local RPC',
  limit: 16 * 1024 * 1024,
  methods: new Set([
    'getnetworkinfo', 'getblockchaininfo', 'getpeerinfo', 'getmempoolinfo',
    'getblockhash', 'getblock', 'help', 'getrawmempool', 'getrawtransaction',
  ]),
};

const WALLET = {
  label: 'Wallet RPC',
  limit: 2 * 1024 * 1024,
  methods: new Set([
    'getwalletinfo', 'getqbitbalance', 'listtransactions', 'getaddressinfo',
    'listreceivedbyaddress', 'gettransaction', 'listdescriptors',
  ]),
};

export function networkDebugEnabled() {
  return ['http', 'https', 'net', 'http2'].some(name => debuglog(name).enabled);
}

export function isWalletName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(value);
}

function validDirectory(path) {
  return typeof path === 'string' && path.isWellFormed() && isAbsolute(path) &&
    path !== '/' && path === resolve(path) && !/[\\\x00-\x1f\x7f]/.test(path);
}

function trustedParent(entry, uid, profile) {
  const trustedOwner = entry.uid === 0 || entry.uid === uid;
  const writable = entry.mode & 0o022;
  const sticky = entry.mode & 0o1000;
  // The wallet also requires a trusted owner for sticky temporary parents.
  return (trustedOwner && !writable) || (sticky && (profile === NODE || trustedOwner));
}

function readCookie(datadir, profile) {
  const uid = process.geteuid();
  const chain = join(datadir, 'regtest');
  const parents = [];
  for (let dir = chain; dir !== dirname(dir); dir = dirname(dir)) parents.push(dir);
  for (const dir of parents.reverse()) {
    const entry = lstatSync(dir);
    const trusted = dir === chain || dir === datadir
      ? entry.uid === uid && !(entry.mode & 0o022)
      : trustedParent(entry, uid, profile);
    if (!entry.isDirectory() || !trusted) throw new Error('Invalid directory');
  }

  // Reopen for every read so a restart can rotate the daemon cookie.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const buffer = Buffer.alloc(78);
  const fd = openSync(join(chain, '.cookie'), flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) ||
        stat.size < 75 || stat.size > 77 || readSync(fd, buffer) !== stat.size) {
      throw new Error('Invalid cookie file');
    }
    const value = buffer.toString('latin1', 0, stat.size);
    if (!/^__cookie__:[0-9a-f]{64}(?:\r?\n)?$/.test(value)) throw new Error('Invalid cookie');
    return value.trimEnd();
  } finally {
    buffer.fill(0);
    closeSync(fd);
  }
}

async function decode(response, profile) {
  const { limit } = profile;
  const encoding = response.headers['content-encoding'];
  const length = Number(response.headers['content-length'] ?? 0);
  const encoded = profile === WALLET ? encoding !== undefined : Boolean(encoding);
  if (response.statusCode !== 200 || encoded || !Number.isFinite(length) || length > limit) {
    throw new Error('Invalid RPC response');
  }

  // Bound the actual byte count even if the server omits Content-Length.
  const parts = [];
  let size = 0;
  for await (const part of response) {
    size += part.length;
    if (size > limit) throw new Error('RPC response too large');
    parts.push(part);
  }
  if (!response.complete) throw new Error('Incomplete RPC response');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  return JSON.parse(text);
}

async function post(port, path, auth, body, profile) {
  // Bypass process proxy settings. Never follow redirects or upgrade.
  const agent = new Agent({ keepAlive: false, proxyEnv: {} });
  try {
    return await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', family: 4, method: 'POST', port, path, auth, agent,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        signal: AbortSignal.timeout(30_000),
      }, response => {
        decode(response, profile).then(resolve, error => {
          response.destroy();
          reject(error);
        });
      });
      req.on('error', reject);
      req.on('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new Error('Unexpected upgrade'));
      });
      req.end(body);
    });
  } finally {
    agent.destroy();
  }
}

function resultOf(reply, id, label) {
  if (reply?.jsonrpc !== '2.0' || reply.id !== id) throw new Error(label + ' validation failed');
  const hasResult = Object.hasOwn(reply, 'result');
  if (Object.hasOwn(reply, 'error')) {
    const code = reply.error?.code;
    if (hasResult || !Number.isSafeInteger(code)) throw new Error(label + ' validation failed');
    throw Object.assign(new Error(label + ' rejected the read'), { code });
  }
  if (!hasResult) throw new Error(label + ' validation failed');
  return reply.result;
}

export function openReadTransport(datadir, port, walletName) {
  if (walletName !== undefined && !isWalletName(walletName)) throw new Error('Wallet RPC validation failed');
  return channel(datadir, port, walletName);
}

// Only the terminal reconciliation command needs the UTXO views. Keep both
// browser transports unchanged and never request the spending transaction.
export function openPaymentNode(datadir, port) {
  const methods = new Set([...NODE.methods, 'gettxout', 'gettxspendingprevout']);
  const read = channel(datadir, port, undefined, methods);
  const valid = (id, n) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) &&
    Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
  return async (method, ...params) => {
    if (NODE.methods.has(method)) return read(method, ...params);
    const [value, index, includePool] = params;
    if (method === 'gettxout' && params.length === 3 && valid(value, index) &&
        typeof includePool === 'boolean') return read(method, value, index, includePool);
    if (method === 'gettxspendingprevout' && params.length === 1 &&
        Array.isArray(value) && value.length >= 1 && value.length <= 73) {
      const outputs = Array.from(value, ({ txid, vout }) => {
        if (!valid(txid, vout)) throw new Error('Invalid outpoint');
        return { txid, vout };
      });
      return read(method, outputs, { mempool_only: true });
    }
    throw new Error('Payment node read refused');
  };
}

// The terminal wallet accepts longer names than the browser. Keep its
// narrow observation interface separate from the viewer's address book.
export function openPaymentWallet(datadir, port, name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new Error('Invalid payment wallet');
  }
  const read = channel(datadir, port, name);
  return async (method, ...params) => {
    const [value] = params;
    if ((method === 'getwalletinfo' || method === 'getqbitbalance') && !params.length) return read(method);
    if (method === 'gettransaction' && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) &&
        params.length === 3 && params[1] === true && params[2] === true) return read(method, value, true, true);
    if (method === 'getaddressinfo' && params.length === 1 && typeof value === 'string' &&
        /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(value)) return read(method, value);
    throw new Error('Payment wallet read refused');
  };
}

function channel(datadir, port, walletName, allowedMethods) {
  const profile = walletName === undefined ? NODE : WALLET;
  const methods = allowedMethods ?? profile.methods;
  if (networkDebugEnabled() || !validDirectory(datadir) || !Number.isInteger(port) ||
      port < 1 || port > 65535) {
    throw new Error(profile.label + ' validation failed');
  }
  const path = profile === NODE ? '/' : '/wallet/' + walletName;
  let sequence = 0;

  return async function read(method, ...params) {
    // Even a new adapter must never request private descriptors.
    const privateDescriptors = method === 'listdescriptors' && (params.length !== 1 || params[0] !== false);
    if (networkDebugEnabled() || !methods.has(method) || privateDescriptors) {
      throw new Error(profile.label + ' validation failed');
    }
    const id = ++sequence;
    let reply;
    try {
      const auth = readCookie(datadir, profile);
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      reply = await post(port, path, auth, body, profile);
    } catch {
      // Never propagate filesystem paths, credentials, headers or response bodies.
      throw new Error(profile.label + ' unavailable');
    }
    return resultOf(reply, id, profile.label);
  };
}
