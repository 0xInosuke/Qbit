import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { createMesh } from '../lab/create-mesh.mjs';
import { loadLink } from '../link.mjs';
import { listenTransport, MAX_REPLY, requestBlocks, requestTip, PeerTipChangedError, StaleLocatorError } from '../core/relay-transport.mjs';

const a = '10.83.0.1', b = '10.83.0.2', c = '10.83.0.3', port = 4781;
const authority = b + ':' + port;
const prefix = '/qbit/v1/blocks?locator=';
const hash = 'ab'.repeat(32);
const longest = Array.from({length:64}, (_, i) => i.toString(16).padStart(64, '0'));
const invalid = [[], [hash, hash], [...longest, hash], [hash.toUpperCase()], ['a'.repeat(63)],
  [hash + '\n'], [hash + '&secret=x'], [hash + '#'], [hash + ','], ['g'.repeat(64)]];

// Simulate the HTTP interface *after* link.mjs has authenticated the socket.
async function listener(t, serve, serveTip) {
  const server = new EventEmitter();
  server.listen = options => {
    assert.deepEqual(options, {host:b, port, exclusive:true});
    queueMicrotask(() => server.emit('listening'));
  };
  server.close = done => done();
  server.closeAllConnections = t.mock.fn();
  let handler;
  const link = {host:b, createServer(fn) { handler = fn; return server; }};
  const close = await listenTransport({link, port, serve, serveTip});
  t.after(async () => {
    await close();
    assert.equal(server.closeAllConnections.mock.callCount(), 1);
  });
  assert.equal(server.requestTimeout, 5000);
  assert.equal(server.headersTimeout, 5000);
  assert.equal(server.maxRequestsPerSocket, 1);
  return async (changes = {}) => {
    const req = {method:'GET', url:prefix + hash, httpVersion:'1.1', socket:{},
      headers:{host:authority, connection:'close'}, headersDistinct:{host:[authority]}, ...changes};
    const result = {};
    await handler(req, {
      writeHead(status, headers) { Object.assign(result, {status, headers}); },
      end(body) { result.body = body; },
    });
    assert.equal(result.headers['Content-Length'], Buffer.byteLength(result.body));
    assert.equal(result.headers.Connection, 'close');
    assert.equal(result.headers['Cache-Control'], 'no-store');
    return result;
  };
}

test('native relay accepts only the exact bodyless locator route before invoking the block source', async t => {
  const source = t.mock.fn(async locator => ({blocks:locator}));
  const query = await listener(t, source);
  for (const changes of [
    {method:'POST'}, {method:'HEAD'}, {httpVersion:'1.0'}, {headers:{}}, {headers:{host:a + ':' + port}},
    {headersDistinct:{host:[authority, authority]}}, {url:'/wallet'}, {url:prefix + hash + '%2C' + hash},
    {url:'https://' + authority + prefix + hash}, ...invalid.map(list => ({url:prefix + list.join(',')})),
    ...['content-length','transfer-encoding','expect','upgrade','authorization','forwarded'].map(name =>
      ({headers:{host:authority, [name]:'1'}})),
  ]) assert.equal((await query(changes)).status, 400);
  assert.equal(source.mock.callCount(), 0);
  const ok = await query({url:prefix + longest.join(',')});
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), {blocks:longest});
  assert.equal(source.mock.callCount(), 1);
});

test('native relay bounds concurrent work, recovers after errors and limits encoded bytes', async t => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const query = await listener(t, async () => {
    calls++;
    if (calls <= 4) return gate.promise;
    if (calls === 5) throw new Error('sensitive detail');
    if (calls === 6) return 'é'.repeat(MAX_REPLY / 2);
    return {};
  });
  const waiting = Array.from({length:4}, () => query());
  assert.equal((await query()).status, 503);
  assert.equal(calls, 4);
  gate.resolve({});
  assert.ok((await Promise.all(waiting)).every(item => item.status === 200));
  const failed = await query();
  assert.equal(failed.status, 503);
  assert.doesNotMatch(failed.body, /sensitive/);
  assert.equal((await query()).status, 413);
  assert.equal((await query()).status, 200);
});

function response(chunks, headers = {}, fields = {}) {
  const length = chunks.reduce((sum, part) => sum + part.length, 0);
  return Object.assign(Readable.from(chunks), {
    statusCode:200, complete:true,
    headers:{'content-type':'application/json', 'content-length':String(length), ...headers}, ...fields,
  });
}

test('native requests use the selected pinned route for paired and mesh links without opening sockets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'qbit-native-links-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const pair = join(root, 'pair'), mesh = join(root, 'mesh');
  execFileSync('sh', [fileURLToPath(new URL('../lab/create-link.sh', import.meta.url)), pair, a, b],
    {stdio:'ignore', timeout:15000});
  createMesh(mesh, [a,b,c]);
  const payload = {blocks:['é']};
  const body = Buffer.from(JSON.stringify(payload));
  const capture = t.mock.method(https, 'get', (options, reply) => {
    reply(response([body.subarray(0, 1), body.subarray(1)]));
    return new EventEmitter();
  });
  for (const [dir, host] of [[pair,b],[mesh,c],[mesh,b]]) {
    const link = loadLink(join(dir, 'A'));
    const result = await requestBlocks(link, host, port, longest);
    assert.deepEqual(result, {data:payload, bytes:body.length});
    const [options] = capture.mock.calls.at(-1).arguments;
    assert.equal(options.host, host);
    assert.equal(options.localAddress, a);
    assert.equal(options.headers.Host, host + ':' + port);
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.minVersion, 'TLSv1.3');
    assert.equal(options.path, prefix + longest.join(','));
    await assert.rejects(requestBlocks(link, '10.83.0.4', port, [hash]), /failed/);
  }
  assert.equal(capture.mock.callCount(), 3);
});

test('native relay rejects invalid locators and endpoints before selecting a route or binding', async t => {
  const link = {host:a, forPeer:t.mock.fn(), createServer:t.mock.fn()};
  for (const list of [...invalid, null, hash, [null], [1], Array(1)]) {
    await assert.rejects(requestBlocks(link, b, port, list), /Invalid/);
  }
  for (const [host, target] of [['localhost',port],['0.0.0.0',port],['1.1.1.1',port],
    [b,0],[b,65536],[b,'443'],[b,1.5]]) {
    await assert.rejects(requestBlocks(link, host, target, [hash]), /Invalid/);
    await assert.rejects(listenTransport({link:{...link, host}, port:target, serve:() => {}}), /Invalid/);
  }
  await assert.rejects(requestBlocks(link, a, port, [hash]), /Invalid/);
  assert.equal(link.forPeer.mock.callCount(), 0);
  assert.equal(link.createServer.mock.callCount(), 0);
});

test('native client rejects redirects, bad framing, truncation, oversized bodies and malformed JSON privately', async t => {
  const body = [Buffer.from('{}')];
  const get = t.mock.fn();
  const link = {host:a, forPeer:() => ({get})};
  const bad = [
    response(body, {location:'https://invalid/'}, {statusCode:302}), response(body, {'content-type':'text/plain'}),
    response(body, {'content-encoding':'gzip'}), response(body, {'transfer-encoding':'chunked'}),
    response(body, {'content-length':String(MAX_REPLY + 1)}), response(body, {'content-length':'1'}),
    response(body, {'content-length':'3'}), response(body, {}, {complete:false}),
    response([Buffer.from([34,255,34])]), response([Buffer.from('sensitive detail')]),
  ];
  for (const item of bad) {
    get.mock.mockImplementationOnce((options, reply) => { reply(item); return new EventEmitter(); });
    await assert.rejects(requestBlocks(link, b, port, [hash]), {message:'Private block request failed'});
    assert.ok(item.destroyed);
  }
  assert.equal(get.mock.callCount(), bad.length);
});

function waitingRequest(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const superseded = new AbortController();
  const request = new EventEmitter();
  const get = t.mock.fn(({ signal }) => {
    signal.addEventListener('abort', () => request.emit('error', new Error('private socket detail')));
    return request;
  });
  const link = { host: a, forPeer: () => ({ get }) };
  const pending = requestBlocks(link, b, port, [hash], superseded.signal);
  const [{ signal }, reply] = get.mock.calls[0].arguments;
  return { superseded, pending, signal, reply, request };
}

test('a preempted locator opens no private request', async t => {
  const get = t.mock.fn();
  const link = { host: a, forPeer: () => ({ get }) };
  await assert.rejects(requestBlocks(link, b, port, [hash], AbortSignal.abort()), StaleLocatorError);
  assert.equal(get.mock.callCount(), 0);
});

test('a stale locator cancels a request before headers and discards a late response', async t => {
  const { superseded, pending, signal, reply } = waitingRequest(t);
  superseded.abort();
  assert.equal(signal.aborted, true);
  const late = response([Buffer.from('{}')]);
  reply(late);
  assert.ok(late.destroyed);
  await assert.rejects(pending, StaleLocatorError);
  assert.equal(getEventListeners(superseded.signal, 'abort').length, 0);
});

test('headers commit a response to completion even when the locator changes in the same turn', async t => {
  const { superseded, pending, signal, reply } = waitingRequest(t);
  const body = Buffer.from('{"blocks":["é"]}');
  reply(response([body.subarray(0, 3), body.subarray(3)]));
  superseded.abort();
  assert.equal(signal.aborted, false);
  assert.deepEqual(await pending, { data: { blocks: ['é'] }, bytes: body.length });
  t.mock.timers.tick(60_000);
  assert.equal(signal.aborted, false);
});

test('a stalled body keeps its deadline after the locator changes', async t => {
  const { superseded, pending, signal, reply } = waitingRequest(t);
  const stream = Object.assign(new Readable({ read() {} }), {
    statusCode: 200, headers: { 'content-type': 'application/json', 'content-length': '2' },
  });
  reply(stream);
  await Promise.resolve();
  superseded.abort();
  t.mock.timers.tick(59_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(pending, { message: 'Private block request timed out' });
  assert.ok(stream.destroyed);
});

test('a connection timeout remains a timeout when superseded before the next turn', async t => {
  const { superseded, pending } = waitingRequest(t);
  t.mock.timers.tick(5_000);
  superseded.abort();
  await assert.rejects(pending, { message: 'Private block request timed out' });
});

test('a peer failure cannot claim the internal stale locator signal', async t => {
  const { superseded, pending, signal, request } = waitingRequest(t);
  request.emit('error', new StaleLocatorError());
  await assert.rejects(pending, { message: 'Private block request failed' });
  assert.equal(getEventListeners(superseded.signal, 'abort').length, 0);
  superseded.abort();
  assert.equal(signal.aborted, false);
});

test('a socket error wins when the locator changes later in the same turn', async t => {
  const { superseded, pending, request } = waitingRequest(t);
  request.emit('error', new Error('private socket detail'));
  superseded.abort();
  await assert.rejects(pending, { message: 'Private block request failed' });
});

test('native client stops pending TCP after five seconds and connected peers after sixty seconds', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const connected of [false,true]) {
    const request = new EventEmitter(), socket = new EventEmitter();
    socket.connecting = true;
    let signal;
    const link = {host:a, forPeer:() => ({get(options) {
      signal = options.signal;
      signal.addEventListener('abort', () => request.emit('error', new Error('sensitive detail')));
      return request;
    }})};
    const pending = requestBlocks(link, b, port, [hash]);
    request.emit('socket', socket);
    if (connected) socket.emit('connect');
    t.mock.timers.tick((connected ? 60000 : 5000) - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    await assert.rejects(pending, {message:'Private block request timed out'});
  }
});

test('native relay closes unfinished TLS handshakes and aborts stalled response bodies', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const server = new EventEmitter();
  server.listen = () => queueMicrotask(() => server.emit('listening'));
  server.close = done => done();
  server.closeAllConnections = () => {};
  const close = await listenTransport({link:{host:b, createServer:() => server}, port, serve:() => ({})});
  const socket = new EventEmitter();
  socket.destroy = t.mock.fn(() => socket.emit('close'));
  server.emit('connection', socket);
  await close();
  assert.equal(socket.destroy.mock.callCount(), 1);

  const stream = new Readable({read() {}});
  stream.statusCode = 200;
  stream.headers = {'content-type':'application/json', 'content-length':'10'};
  const link = {host:a,forPeer:() => ({get(options,reply) { reply(stream); return new EventEmitter(); }})};
  const pending = requestBlocks(link, b, port, [hash]);
  await Promise.resolve();
  t.mock.timers.tick(60000);
  await assert.rejects(pending, /timed out/);
  assert.equal(stream.destroyed, true);
});

test('the optional private tip route serves exactly one hash under the block request restrictions', async t => {
  const url = '/qbit/v1/tip';
  const blocks = t.mock.fn();
  const tip = t.mock.fn(() => hash);
  const legacy = await listener(t, blocks);
  const query = await listener(t, blocks, tip);
  assert.equal((await legacy({url})).status, 400);
  for (const change of [{method:'POST'}, {url:url + '?'}, {headers:{host:authority, upgrade:'x'}},
    {headers:{host:authority, 'content-length':'1'}}, {headers:{host:a + ':' + port}}]) {
    assert.equal((await query({url, ...change})).status, 400);
  }
  assert.equal(tip.mock.callCount(), 0);
  const result = await query({url});
  assert.equal(result.status, 200);
  assert.equal(result.body, JSON.stringify(hash));
  tip.mock.mockImplementationOnce(() => ({hash}));
  assert.equal((await query({url})).status, 503);
  assert.equal(blocks.mock.callCount(), 0);
});

test('a private tip read is pinned, bounded to 66 bytes and cancellable', async t => {
  const get = t.mock.fn();
  const link = {host:a, forPeer:host => { assert.equal(host, b); return {get}; }};
  await assert.rejects(requestTip(link, '1.1.1.1', port), /Invalid/);
  await assert.rejects(requestTip(link, b, port, AbortSignal.abort()), StaleLocatorError);
  assert.equal(get.mock.callCount(), 0);
  for (const value of [hash, hash + '0', hash.toUpperCase(), [], null]) {
    get.mock.mockImplementationOnce((options, reply) => {
      assert.equal(options.path, '/qbit/v1/tip');
      reply(response([Buffer.from(JSON.stringify(value))]));
      return new EventEmitter();
    });
    if (value === hash) assert.deepEqual(await requestTip(link, b, port), {data:hash, bytes:66});
    else await assert.rejects(requestTip(link, b, port), /failed|Invalid/);
  }
});

test('the tip guard compares the returned page snapshot and withholds a stale body', async t => {
  const newer = 'cd'.repeat(32);
  const locator = [newer, hash];
  const serve = t.mock.fn(async () => ({tip:newer, blocks:['body']}));
  const query = await listener(t, serve, () => hash);
  const probe = await query({url:'/qbit/v1/tip'});
  assert.equal(probe.headers['X-Qbit-Tip-Guard'], '1');
  const url = prefix + locator.join(',') + '&tip=' + hash;
  const conflict = await query({url});
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body, '');
  assert.deepEqual(serve.mock.calls[0].arguments, [locator]);
  serve.mock.mockImplementationOnce(() => ({tip:hash, blocks:[]}));
  assert.equal((await query({url})).status, 200);
  const legacy = await query({url:prefix + locator.join(',')});
  assert.deepEqual(JSON.parse(legacy.body).blocks, ['body']);
});

test('tip conditions cannot extend a locator, change its anchor or target the original service', async t => {
  const source = t.mock.fn(() => ({tip:longest[1], blocks:[]}));
  const query = await listener(t, source, () => hash);
  const basic = await listener(t, source);
  const url = prefix + longest.join(',') + '&tip=' + longest[1];
  assert.equal((await basic({url})).status, 400);
  for (const bad of [url+'&tip='+hash, url+'&x=1', url.slice(0,-1), prefix+hash+'&tip='+hash,
    prefix+longest.join(',')+'&tip='+longest[2], prefix+longest.join(',')+','+hash+'&tip='+longest[1]]) {
    assert.equal((await query({url:bad})).status, 400);
  }
  assert.equal(source.mock.callCount(), 0);
  assert.equal((await query({url})).status, 200);
});

test('only a complete empty conflict from a conditional read can trigger a retry', async () => {
  const locator = [hash, longest[1]];
  let payload, path;
  const link = {host:a, forPeer:() => ({get(options, reply) {
    path = options.path;
    reply(payload);
    return new EventEmitter();
  }})};
  payload = response([Buffer.from(JSON.stringify(hash))], {'x-qbit-tip-guard':'1'});
  assert.deepEqual(await requestTip(link,b,port), {data:hash,bytes:66,guarded:true});
  const get = expected => requestBlocks(link,b,port,locator,undefined,expected);
  await assert.rejects(get(hash), /Invalid/);
  payload = response([], {}, {statusCode:409});
  await assert.rejects(get(locator[1]), PeerTipChangedError);
  assert.equal(path, prefix + locator.join(',') + '&tip=' + locator[1]);
  payload = response([], {}, {statusCode:409});
  await assert.rejects(get(), /request failed/);
  assert.equal(path, prefix + locator.join(','));
  for (const item of [
    response([Buffer.from('{}')], {}, {statusCode:409}),
    response([], {}, {statusCode:409,complete:false}),
    response([], {'transfer-encoding':'chunked'}, {statusCode:409}),
    response([], {}, {statusCode:500}),
  ]) {
    payload = item;
    await assert.rejects(get(locator[1]), /request failed/);
  }
});
