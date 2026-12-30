// Independent QBIT explorer. Only the in-memory demo can mine.
// A file selected with --ledger is an external node's read-only public chain.
import { createServer } from 'node:http';
import { readFileSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { formatAmount } from './chain.mjs';
import { TARGET_SECONDS } from './difficulty.mjs';
import { savePublicJson } from './store.mjs';
import { ExplorerIndex } from './explorer/index.mjs';
import { ExplorerSource, DEMO_LIMIT } from './explorer/source.mjs';

const assets = new Map([
  ['/', 'index.html', 'text/html'],
  ['/style.css', 'style.css', 'text/css'],
  ['/chain.svg', 'chain.svg', 'image/svg+xml'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/favicon.svg', '../../web/favicon.svg', 'image/svg+xml'],
].map(([path, name, mime]) => [path, [readFileSync(new URL('./explorer/public/' + name, import.meta.url)), mime]]));

const PAGE = 12;
function view(index, info, params) {
  if (params.has('q')) {
    const match = index.lookup(params.get('q'));
    if (!match) return { info, type: 'missing' };
    const result = { info, ...match };
    if (match.type === 'block') {
      result.transactions = match.item.txids.map(id => index.lookup(id).item);
    }
    return result;
  }
  const type = params.get('list');
  if (type === 'blocks' || type === 'transactions') {
    const total = type === 'blocks' ? info.height + 1 : info.txCount;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const requested = Number(params.get('page'));
    const page = Number.isSafeInteger(requested) ? Math.max(1, Math.min(pages, requested)) : 1;
    return { info, type, page, pages, total, rows: index[type]((page - 1) * PAGE, PAGE) };
  }
  return { info, type: 'overview', blocks: index.blocks(0, 6), transactions: index.transactions(0, 6) };
}

export function explorerServer({ ledger, seed, dataDir, intervalMs = TARGET_SECONDS * 1000,
  auto = true, previewHost, idleMs = 0 } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100) throw new Error('Invalid block interval');
  if (previewHost && !/^[a-z0-9.-]+$/i.test(previewHost)) throw new Error('Invalid preview host');
  let file;
  if (dataDir !== undefined) {
    if (ledger !== undefined || !dataDir.trim()) throw new Error('Use a dedicated demo directory without --ledger');
    mkdirSync(dataDir, {recursive:true, mode:0o700});
    file = join(dataDir, 'qbit-explorer.json');
    if (lstatSync(file, {throwIfNoEntry:false})) seed = file;
  }
  const source = new ExplorerSource({ledger, seed});
  const index = new ExplorerIndex(source.chain);
  if (file && !lstatSync(file, {throwIfNoEntry:false})) savePublicJson(file, source.chain.snapshot());
  const demo = source.mode === 'demo';
  let enabled = demo && auto && source.chain.height < DEMO_LIMIT;
  let timer, nextAt = null, lastVisit = Date.now(), warning = null;
  let writeFailed = false;
  let tip, summary;
  function refresh() {
    if (demo) return;
    try {
      if (source.refresh()) index.refresh(source.chain);
      warning = null;
    } catch {
      warning = 'Cannot verify the latest file. Showing the last verified ledger.';
    }
  }
  function stopTimer() {
    clearTimeout(timer);
    timer = undefined;
    nextAt = null;
  }
  function schedule() {
    stopTimer();
    if (!enabled) return;
    nextAt = Date.now() + intervalMs;
    timer = setTimeout(() => {
      stopTimer();
      // Hosted demos use no mining CPU while the explorer has no viewers.
      if (idleMs && Date.now() - lastVisit >= idleMs) return;
      try { mine(); } catch { enabled = false; }
    }, intervalMs);
    timer.unref();
  }
  function mine() {
    stopTimer();
    try {
      source.mine();
      index.refresh(source.chain);
      if (file) {
        try { savePublicJson(file, source.chain.snapshot()); }
        catch { writeFailed = true; throw new Error('Checkpoint failed'); }
      }
      warning = null;
      if (source.chain.height >= DEMO_LIMIT) enabled = false;
      schedule();
    } catch {
      enabled = false;
      warning = writeFailed ? 'Mining stopped. The latest block is in memory only. Export the ledger before restarting.'
        : 'Mining paused. Check the demo limit or wait for the block clock to catch up.';
      throw new Error(warning);
    }
  }
  function status() {
    const c = source.chain;
    if (tip !== c.tip) {
      tip = c.tip;
      summary = {height:c.height, tip, supply:formatAmount(c.supply), txCount:index.txCount,
        bits:c.nextBits, work:String(c.work), labels:source.labels, mode:source.mode};
    }
    const locked = !demo || writeFailed || c.height >= DEMO_LIMIT;
    return {...summary, auto:enabled, nextAt, now:Date.now(), intervalMs, locked,
      warning:warning ?? (locked && demo ? 'Demo limit reached. Export the ledger and start a fresh demo.' : null)};
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    const reply = (code, data) => {
      res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const deny = () => reply(403, {error:'Request denied for this explorer.'});
    const local = '127.0.0.1:' + req.socket.localPort;
    const localRequest = req.headers.host === local && req.socket.remoteAddress === '127.0.0.1';
    const origin = req.headers.origin;
    if (!previewHost && !localRequest) return deny();
    if (origin && !(localRequest && origin === 'http://' + local) &&
        !(previewHost && origin === 'https://' + previewHost)) return deny();
    if (req.method === 'GET') {
      const asset = assets.get(req.url);
      if (asset) {
        res.writeHead(200, {'Content-Type':asset[1]+'; charset=utf-8'});
        return res.end(asset[0]);
      }
      const raw = /^\/api\/raw\/([a-f0-9]{64})(?:\/([a-f0-9]{64}))?$/.exec(req.url);
      if (raw) {
        refresh();
        const record = index.record(raw[1], raw[2]);
        if (!record) return reply(404, {error:'Record not found on the verified chain.'});
        return reply(200, record);
      }
      if (req.url === '/api/ledger') {
        refresh();
        res.setHeader('Content-Disposition','attachment; filename="qbit-height-'+source.chain.height+'.json"');
        return reply(200,source.chain.snapshot());
      }
      if (req.url === '/api/view' || req.url.startsWith('/api/view?')) {
        if (req.url.length > 1024) return reply(400,{error:'Query too long.'});
        lastVisit = Date.now();
        if (enabled && !timer) schedule();
        refresh();
        return reply(200,view(index,status(),new URL(req.url,'http://localhost').searchParams));
      }
    }
    if (req.method === 'POST' && req.url === '/api/mining') {
      if (!demo || (previewHost && !origin) || req.headers['x-qbit'] !== '1' ||
          req.headers['content-type']?.split(';')[0] !== 'application/json') return deny();
      let action;
      try {
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 128) return reply(413,{error:'Request too large.'});
        }
        action = JSON.parse(raw).action;
      } catch { return reply(400,{error:'Invalid request.'}); }
      if (!['pause','resume','mine'].includes(action)) return reply(400,{error:'Invalid mining action.'});
      if (status().locked) return reply(409,{error:status().warning});
      lastVisit = Date.now();
      if (action === 'mine') {
        try { mine(); } catch { return reply(409,{error:warning}); }
      } else if (enabled !== (action === 'resume')) {
        enabled = action === 'resume';
        schedule();
      }
      return reply(200, {info:status()});
    }
    reply(404,{error:'Not found.'});
  });
  server.on('listening', schedule);
  server.on('close', stopTimer);
  return server;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({options:{
      ledger:{type:'string'}, seed:{type:'string'}, 'data-dir':{type:'string'},
      paused:{type:'boolean'}, help:{type:'boolean'},
    }});
    if (values.help) {
      console.log('Usage: node explorer.mjs [--ledger <public-file> | --seed <public-file>] [--data-dir <demo-directory>] [--paused]');
    } else {
      const port = Number(process.env.PORT ?? 3718);
      const previewHost = process.env.CODEX_PREVIEW_HOST;
      const host = previewHost ? '0.0.0.0' : '127.0.0.1';
      explorerServer({ledger:values.ledger, seed:values.seed, dataDir:values['data-dir'],
        auto:!values.paused, previewHost, idleMs:previewHost ? 60000 : 0}).listen(port,host,() => {
        console.log('QBIT Explorer', previewHost ? 'https://'+previewHost : 'http://'+host+':'+port);
        console.log(values.ledger ? 'Read-only ledger. Mining disabled.' : 'Private demo. Test coins have no monetary value.');
      });
    }
  } catch (e) {
    console.error('Explorer startup failed.', e.message);
    process.exitCode = 1;
  }
}
