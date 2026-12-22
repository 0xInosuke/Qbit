import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { Chain } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';
import { createMesh } from '../lab/create-mesh.mjs';
import { loadLink } from '../link.mjs';
import { buildDelta } from '../sync.mjs';
import { chooseChain, resolveSources } from '../peer.mjs';

const hosts = ['10.31.0.1', '10.31.0.2', '10.31.0.3'];
const signal = () => new AbortController().signal;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'qbit-config-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  return join(root, 'mesh');
}

test('provisioning refuses invalid addresses and never overwrites an existing credential directory', t => {
  const dir = fixture(t);
  for (const list of [[], hosts.slice(0,1), [...hosts, ...hosts], [...hosts,hosts[2]],
    [hosts[0],'8.8.8.8'],[hosts[0],'127.0.0.1'],[hosts[0],'10.31.00.8']]) {
    assert.throws(() => createMesh(dir, list), /RFC 1918/);
  }
  createMesh(dir, hosts);
  const cert = readFileSync(join(dir, 'A', 'self.crt'));
  assert.throws(() => createMesh(dir, hosts), { code:'EEXIST' });
  assert.ok(cert.equals(readFileSync(join(dir, 'A', 'self.crt'))));
  for (const name of 'ABC') {
    const node = join(dir, name);
    assert.equal(statSync(node).mode & 0o077, 0);
    assert.equal(statSync(join(node, 'self.key')).mode & 0o077, 0);
    assert.deepEqual(readdirSync(node).sort(), ['link.json','peer-0.crt','peer-1.crt','self.crt','self.key']);
  }
});

test('distinct pinned hosts may share a port, but ambiguous and unconfigured targets are refused', t => {
  const dir = fixture(t);
  createMesh(dir, hosts);
  const link = loadLink(join(dir,'A'));
  const good = hosts.slice(1).map(ip => ip + ':4718');
  const sources = resolveSources(good, link, 4718);
  assert.deepEqual(sources.map(s => s.endpoint), good);
  assert.deepEqual(sources.map(s => s.link.remote), hosts.slice(1));
  assert.deepEqual(sources.map(s => s.port), [4718,4718]);
  for (const bad of ['4718', '10.31.0.4:4718', '10.31.0.1:4718', '8.8.8.8:4718',
    '10.31.0.3:0', '10.31.0.2:65536', '10.31.0.2:0042', '10.31.0.2:12:13',
    'https://10.31.0.2:4718', '10.31.0.2:4718/path','localhost:4718']) {
    assert.throws(() => resolveSources([good[0],bad], link, 0));
  }
  assert.throws(() => resolveSources([good[0],good[0]], link, 0), /Duplicate/);
  assert.throws(() => resolveSources(good, null, 0), /link/);
  assert.throws(() => resolveSources(['123'], null, 123), /this node/);
  assert.throws(() => resolveSources(['1','2','3','4','5'], null, 0), /at most/);
  assert.equal(resolveSources(['4720'], null, 4718)[0].endpoint,'127.0.0.1:4720');
});

test('single-peer links preserve bare-port syntax without duplicate aliases', t => {
  const dir = fixture(t);
  createMesh(dir,hosts.slice(0,2));
  const link = loadLink(join(dir,'B'));
  const explicit = hosts[0]+':4718';
  assert.equal(resolveSources(['4718'],link,4718)[0].endpoint, explicit);
  assert.throws(() => resolveSources(['4718',explicit],link,4718),/Duplicate/);
});

// Controlled responses without external connections. Delay individual replies
// to prove concurrent fan-out and stable first-configured tie breaking.
function scripted(ip, chain, queue) {
  const endpoint = ip + ':4718';
  return {
    endpoint, port:4718,
    link: { get({port,path}, cb) {
      const req = new EventEmitter();
      assert.equal(port,4718);
      assert.ok(path.startsWith('/sync?have='));
      queue.push(() => {
        const data = buildDelta(chain, path.slice('/sync?have='.length));
        const response = Readable.from([Buffer.from(JSON.stringify(data))]);
        response.statusCode = 200;
        response.headers = { 'content-type':'application/json' };
        cb(response);
      });
      return req;
    } },
  };
}

test('parallel pulls keep configured priority across reversed responses and never switch a local tie', async () => {
  const a = new Chain(), b = new Chain();
  a.mine(createWallet().address);
  b.mine(createWallet().address);
  const queue = [];
  const sources = [scripted(hosts[1],a,queue),scripted(hosts[2],b,queue)];
  for (const local of [new Chain(), b]) {
    const pending = chooseChain(local, sources, true, signal());
    assert.equal(queue.length, 2);
    queue.pop()();
    await new Promise(resolve => setImmediate(resolve));
    queue.pop()();
    const { best, matching, stats } = await pending;
    const index = local === b ? 1 : 0;
    assert.equal(best.tip, [a,b][index].tip);
    assert.deepEqual(matching,[sources[index]]);
    assert.deepEqual(stats.sources.map(s => s.tip), [a.tip,b.tip]);
    assert.deepEqual(stats.sources.map(s => s.endpoint),sources.map(s => s.endpoint));
    assert.equal(stats.receivedBlocks, local === b ? 1 : 2);
  }
});

test('when all sources fail, record failure without replacing the current chain or reporting stale successes', async t => {
  const local = new Chain();
  local.mine(createWallet().address);
  const before = local.snapshot();
  const sources = hosts.slice(1).map(ip => ({ endpoint:ip+':4718',port:4718,
    link: { get() { throw new Error('offline'); } } }));
  t.mock.method(console,'error',()=>{});
  await assert.rejects(chooseChain(local,sources,true,signal()),error => {
    assert.equal(error.stats.failedSources,2);
    assert.equal(error.stats.validSources,0);
    assert.equal(error.stats.receivedBlocks,0);
    assert.deepEqual(error.stats.sources, sources.map(s=>({endpoint:s.endpoint,ok:false,reason:'failed'})));
    return true;
  });
  assert.deepEqual(local.snapshot(),before);
});

test('the TCP deadline ends at connect and leaves the larger transfer budget intact', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const local = new Chain();
  const sockets = [];
  const requests = [];
  const sources = hosts.slice(1).map(ip => ({
    endpoint:ip+':4718', port:4718,
    link:{ get(options, cb) {
      const req = new EventEmitter();
      const socket = Object.assign(new EventEmitter(), { connecting:true });
      req.destroy = err => { req.destroyed = true; req.emit('error',err); req.emit('close'); };
      sockets.push(socket);
      requests.push({req,cb});
      return req;
    } },
  }));
  t.mock.method(console, 'error', () => {});
  const result = chooseChain(local,sources,true,signal());
  requests.forEach(({req},i) => req.emit('socket',sockets[i]));
  t.mock.timers.tick(4999);
  assert.ok(requests.every(({req}) => !req.destroyed));
  sockets[1].emit('connect');
  t.mock.timers.tick(2);
  assert.ok(requests[0].req.destroyed);
  assert.ok(!requests[1].req.destroyed);
  const data = { base:local.tip, tip:local.tip, blocks:[] };
  const stream = Readable.from([Buffer.from(JSON.stringify(data))]);
  stream.statusCode = 200;
  stream.headers = { 'content-type':'application/json' };
  requests[1].cb(stream);
  const {stats} = await result;
  assert.equal(stats.sources[0].reason,'connect-timeout');
  assert.equal(stats.sources[1].ok,true);
  assert.equal(stats.validSources,1);
  assert.equal(stats.failedSources,1);
});
