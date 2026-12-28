import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { requestFreshBlocks } from '../core/body-refresh.mjs';
import { MAX_REPLY, requestBlocks, StaleLocatorError } from '../core/relay-transport.mjs';

const host = '10.83.0.1';
const peer = '10.83.0.2';
const port = 4719;
const locator = ['ab'.repeat(32)];
const page = Buffer.from('{"blocks":["é"]}');
const decoded = { data: { blocks: ['é'] }, bytes: page.length };
const failed = { message: 'Private block request failed' };
const timedOut = { message: 'Private block request timed out' };

// Stand in for the authenticated HTTP route. Keep the real transport
// parser, reader, timers and abort signals on the receiving side.
function exchange(client = requestFreshBlocks, controller = new AbortController()) {
  const request = new EventEmitter();
  const reply = Object.assign(new Readable({ read() {} }), {
    statusCode: 200,
    headers: { 'content-type': 'application/json', 'content-length': String(page.length) },
    complete: false,
  });
  let accept;
  const link = {
    host,
    forPeer(address) {
      assert.equal(address, peer);
      return {
        get(options, callback) {
          assert.equal(options.port, port);
          assert.equal(options.path, '/qbit/v1/blocks?locator=' + locator[0]);
          options.signal.addEventListener('abort', () => request.emit('error', new Error('socket detail')));
          accept = callback;
          return request;
        },
      };
    },
  };
  const pending = client(link, peer, port, locator, controller?.signal);
  return {
    request, reply, pending,
    headers() { accept(reply); },
    advance() { controller.abort(); },
    finish(bytes = page) {
      reply.complete = true;
      reply.push(bytes);
      reply.push(null);
    },
    cleaned() { assert.equal(getEventListeners(controller.signal, 'abort').length, 0); },
  };
}

test('a delayed body can be superseded after valid headers without waiting for the deadline', async () => {
  const tx = exchange();
  tx.headers();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  tx.advance();
  await assert.rejects(tx.pending, StaleLocatorError);
  assert.ok(tx.reply.destroyed);
  tx.cleaned();
});

test('the previous client finishes the same delayed body after the locator advances', async () => {
  const tx = exchange(requestBlocks);
  tx.headers();
  tx.advance();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  tx.finish();
  assert.deepEqual(await tx.pending, decoded);
  tx.cleaned();
});

test('supersession in the headers callback turn cancels an empty stream', async () => {
  const tx = exchange();
  tx.headers();
  tx.advance();
  await assert.rejects(tx.pending, StaleLocatorError);
  tx.cleaned();
});

test('a queued byte commits the transfer even before the stream reader runs', async () => {
  const tx = exchange();
  tx.headers();
  tx.reply.push(page.subarray(0, 1));
  tx.advance();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  tx.finish(page.subarray(1));
  assert.deepEqual(await tx.pending, decoded);
  tx.cleaned();
});

test('the first byte remains accounted for after the decoder drains its buffer', async () => {
  const tx = exchange();
  tx.headers();
  tx.reply.push(page.subarray(0, 1));
  await nextTurn();
  assert.equal(tx.reply.readableLength, 0);
  assert.ok(tx.reply.readableDidRead);
  tx.advance();
  await nextTurn();
  tx.finish(page.subarray(1));
  assert.deepEqual(await tx.pending, decoded);
  tx.cleaned();
});

test('a peer closing after the first byte cannot trigger a new locator retry', async () => {
  const tx = exchange();
  tx.headers();
  tx.reply.push(page.subarray(0, 1));
  await nextTurn();
  tx.advance();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  tx.reply.destroy(new Error('connection closed during transfer'));
  await assert.rejects(tx.pending, failed);
  tx.cleaned();
});

test('a superseded partial page still has to pass the JSON decoder', async () => {
  const tx = exchange();
  tx.headers();
  tx.reply.push(page.subarray(0, 1));
  tx.advance();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  tx.finish(Buffer.alloc(page.length - 1, 0x20));
  await assert.rejects(tx.pending, failed);
  tx.cleaned();
});

test('a complete response stays valid when superseded before decoding', async () => {
  const tx = exchange();
  tx.headers();
  tx.finish();
  tx.advance();
  assert.deepEqual(await tx.pending, decoded);
  tx.cleaned();
});

test('the one allowed retry without a signal still uses the same strict client', async () => {
  const tx = exchange(requestFreshBlocks, null);
  tx.headers();
  tx.finish();
  assert.deepEqual(await tx.pending, decoded);
  const short = exchange(requestFreshBlocks, null);
  short.headers();
  short.finish(page.subarray(1));
  await assert.rejects(short.pending, failed);
});

test('pre-header cancellation still closes the late response', async () => {
  const tx = exchange();
  tx.advance();
  tx.headers();
  await assert.rejects(tx.pending, StaleLocatorError);
  assert.ok(tx.reply.destroyed);
  tx.cleaned();
});

test('the adapter never selects a peer for a stale or invalid request', async () => {
  const link = { host, forPeer: () => assert.fail('opened a route') };
  await assert.rejects(requestFreshBlocks(link, peer, port, locator, AbortSignal.abort()), StaleLocatorError);
  for (const [address, hashes] of [[host, locator], ['example.org', locator], [peer, []]]) {
    const controller = new AbortController();
    await assert.rejects(requestFreshBlocks(link, address, port, hashes, controller.signal), /Invalid private/);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
});

for (const [name, change] of [
  ['redirect', reply => { reply.statusCode = 302; }],
  ['unsupported encoding', reply => { reply.headers['content-encoding'] = 'gzip'; }],
  ['ambiguous length', reply => { reply.headers['transfer-encoding'] = 'chunked'; }],
  ['oversized response', reply => { reply.headers['content-length'] = String(MAX_REPLY + 1); }],
  ['incorrect media type', reply => { reply.headers['content-type'] = 'text/plain'; }],
]) {
  test('body refresh rejects invalid headers (' + name + ')', async () => {
    const tx = exchange();
    change(tx.reply);
    tx.headers();
    tx.advance();
    await assert.rejects(tx.pending, failed);
    assert.ok(tx.reply.destroyed);
    tx.cleaned();
  });
}

test('a failed response cannot claim a new locator retry', async () => {
  const tx = exchange();
  tx.headers();
  await nextTurn();
  tx.reply.destroy(new StaleLocatorError());
  tx.advance();
  await assert.rejects(tx.pending, failed);
  tx.cleaned();
});

test('a peer error before headers takes precedence over a later tip change', async () => {
  const tx = exchange();
  tx.request.emit('error', new Error('socket detail'));
  tx.advance();
  await assert.rejects(tx.pending, failed);
  tx.cleaned();
});

test('a partial body cannot turn a deadline into a stale locator retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tx = exchange();
  tx.headers();
  tx.reply.push(page.subarray(0, 1));
  await nextTurn();
  tx.advance();
  await nextTurn();
  assert.equal(tx.reply.destroyed, false);
  t.mock.timers.tick(60_000);
  await assert.rejects(tx.pending, timedOut);
  tx.cleaned();
});

test('an expired empty response stays a timeout when the locator changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tx = exchange();
  tx.headers();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  tx.advance();
  await assert.rejects(tx.pending, timedOut);
  tx.cleaned();
});
