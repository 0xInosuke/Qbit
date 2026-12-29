// Local demonstration controller. The browser never receives signing keys.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { Chain, blockBytes, parseAmount, formatAmount, txid } from './chain.mjs';
import { Mempool } from './mempool.mjs';
import { applyDelta, buildDelta, makeLocator } from './sync.mjs';
import { INITIAL_BITS } from './difficulty.mjs';
import { addressOf, createWallet } from './wallet.mjs';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

export function createLab() {
  const wallets = ['Alice', 'Bob', 'Carol'].map(name => ({ name, ...createWallet() }));
  const ids = ['A','B','C'];
  const nodes = new Map(ids.map(id => [id, new Chain()]));
  const pools = new Map(ids.map(id => [id, new Mempool()]));
  const offline = new Set();
  nodes.get('A').mine(wallets[0].address);

  function wallet(name) {
    const w = wallets.find(w => w.name === name);
    if (!w) throw new Error('Select a test wallet');
    return w;
  }

  const names = new Map(wallets.map(w => [w.address, w.name]));
  function transfer(tx) {
    return {
      from: names.get(addressOf(tx.publicKey)), to: names.get(tx.outputs[0].address),
      amount: formatAmount(tx.outputs[0].value), txid: txid(tx),
    };
  }
  function summary(block) {
    return {
      height: block.height, hash: block.hash, miner: names.get(block.miner) ?? null,
      reward: formatAmount(block.reward), txCount: block.transactions.length,
      bytes: blockBytes(block),
      bits: block.height === 0 ? 0 : (block.bits ?? INITIAL_BITS),
      transfers: block.transactions.map(transfer),
    };
  }

  function state() {
    return {
      nodes: Array.from(nodes, ([name, chain]) => {
        const pending = pools.get(name).snapshot();
        const reserved = new Set(pending.flatMap(tx => tx.inputs));
        return {
          name, online: !offline.has(name), height: chain.height, tip: chain.tip, supply: formatAmount(chain.supply),
          work: String(chain.work), nextBits: chain.nextBits,
          pending: pending.map(transfer),
          blocks: chain.snapshot().reverse().map(summary),
          balances: wallets.map(w => formatAmount(chain.balance(w.address))),
          availableBalances: wallets.map(w => formatAmount(chain.balance(w.address, reserved))),
        };
      }),
      wallets: wallets.map(({ name, address }) => ({ name, address })),
    };
  }

  function act(request) {
    const { node, action, miner, from, to, amount } = request ?? {};
    const chain = nodes.get(node);
    if (!chain) throw new Error('Select a node');
    const pool = pools.get(node);
    function sources() {
      if (offline.has(node)) throw new Error('This node is offline. Reconnect first.');
      const source = request.source;
      if (source !== undefined && (!nodes.has(source) || source === node)) {
        throw new Error('Select a different valid source node');
      }
      const options = ids.filter(id => id !== node && !offline.has(id) &&
        (source === undefined || source === id));
      if (!options.length) throw new Error('No source nodes are online');
      return options;
    }
    let receipt;
    switch (action) {
      case 'offline':
        offline.add(node);
        break;
      case 'online':
        offline.delete(node);
        break;
      case 'verify':
        chain.verify();
        break;
      case 'sync': {
        const locator = makeLocator(chain);
        let best = chain, remote, receivedBlocks = 0;
        for (const id of sources()) {
          const delta = buildDelta(nodes.get(id), locator);
          const candidate = applyDelta(chain, delta);
          if (candidate.work > best.work) {
            best = candidate;
            remote = id;
            receivedBlocks = delta.blocks.length;
          }
        }
        if (best === chain) throw new Error('No online source has more cumulative work than the local chain');
        const changes = pool.reorganize(chain, best);
        nodes.set(node, best);
        receipt = { remote, receivedBlocks, ...changes };
        break;
      }
      case 'relay': {
        const matched = sources().filter(id => nodes.get(id).tip === chain.tip);
        if (!matched.length) throw new Error('Sync the nodes until their tip hashes match before receiving transactions');
        receipt = { remote:matched.join(' and '), added:0, removed:0, skipped:0 };
        for (const id of matched) {
          const result = pool.merge(chain, pools.get(id).snapshot());
          receipt.added += result.added;
          receipt.skipped += result.skipped;
        }
        break;
      }
      case 'queue':
      case 'mine':
      case 'send': {
        if (chain.height >= 500) throw new Error('Demo limit reached. Export the ledger and restart.');
        if (action === 'mine') {
          chain.mine(wallet(miner).address, pool.select(chain));
        } else {
          if (from === to) throw new Error('Choose different wallets');
          const reserved = new Set(pool.snapshot().flatMap(tx => tx.inputs));
          const tx = chain.payment(wallet(from), wallet(to).address, parseAmount(amount), reserved);
          if (action === 'queue') {
            pool.add(chain, tx);
            break;
          }
          // Instant confirmation includes this payment only. Explicit mining drains the pool.
          chain.mine(wallet(miner).address, [tx]);
        }
        pool.reconcile(chain);
        break;
      }
      default: throw new Error('Unknown action');
    }
    return receipt ? { ...state(), receipt } : state();
  }

  return { state, act, snapshot: name => nodes.get(name).snapshot() };
}

export function localServer() {
  const lab = createLab();
  const files = new Map(Array.from(staticFiles, ([path, [file, type]]) =>
    [path, [readFileSync(new URL('./web/' + file, import.meta.url)), type]]));
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      return json(403, { error: 'Use the local address to access this page' });
    }
    if (req.method === 'GET') {
      if (req.url === '/api/resources') {
        const { user, system } = process.cpuUsage();
        return json(200, {
          rssMiB: process.memoryUsage.rss() / (1024 * 1024),
          cpuSeconds: (user + system) / 1_000_000,
          uptimeSeconds: process.uptime(),
        });
      }
      if (req.url === '/api/state') return json(200, lab.state());
      if (/^\/api\/export\/[ABC]$/.test(req.url)) {
        const name = req.url.at(-1);
        res.setHeader('Content-Disposition', 'attachment; filename="qbit-' + name + '.json"');
        return json(200, lab.snapshot(name));
      }
      if (files.has(req.url)) {
        const [data, type] = files.get(req.url);
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return res.end(data);
      }
    }
    if (req.method === 'POST' && req.url === '/api/action') {
      // Keep existing local clients working across the project rename.
      const client = req.headers['x-qbit'] ?? req.headers['x-qchain'];
      if (client !== '1' || req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return json(403, { error: 'Invalid request format' });
      }
      try {
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 2048) return json(413, { error: 'Request too large' });
        }
        return json(200, lab.act(JSON.parse(raw)));
      } catch (err) {
        return json(400, { error: err instanceof SyntaxError ? 'Could not read the request' : err.message });
      }
    }
    json(404, { error: 'Not found' });
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3717);
  const server = localServer();
  server.listen(port, '127.0.0.1', () => {
    console.log('QBIT local testnet  http://127.0.0.1:' + server.address().port);
    console.log('Test coins have no monetary value. Press Ctrl+C to stop and discard the blocks and temporary wallets.');
  });
}
