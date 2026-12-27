import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createReturnGate } from '../lab/return-gate.mjs';

const host = '127.0.0.1';

test('the return gate accepts only numeric TCP ports', async () => {
  for (const port of [0, -1, 65536, 1.5, NaN, '4712', undefined, { port: 4712 }]) {
    await assert.rejects(createReturnGate(port), RangeError);
  }
});

test('the cold gate drops early connections and forwards only fresh loopback traffic', { timeout: 5000 }, async t => {
  let dials = 0;
  const target = createServer(socket => {
    dials++;
    assert.equal(socket.localAddress, host);
    assert.equal(socket.remoteAddress, host);
    socket.on('error', () => socket.destroy());
    socket.pipe(socket);
  });
  target.listen({ host, port: 0, exclusive: true });
  await once(target, 'listening');
  t.after(() => target.close());
  const gate = await createReturnGate(target.address().port);
  t.after(() => gate.close());

  const early = connect({ host, port: gate.port });
  early.on('error', () => early.destroy());
  early.write('before');
  await new Promise(resolve => early.once('close', resolve));
  assert.equal(gate.forwarded, 0);
  assert.equal(dials, 0);

  await gate.enable();
  assert.throws(() => gate.enable(), /Cannot enable/);
  const client = connect({ host, port: gate.port });
  t.after(() => client.destroy());
  await once(client, 'connect');
  assert.equal(client.remoteAddress, host);
  const echo = once(client, 'data');
  client.write('after');
  assert.equal((await echo)[0].toString(), 'after');
  assert.equal(gate.forwarded, 1);
  assert.equal(dials, 1);
  const disconnected = once(client, 'close');
  await Promise.all([gate.close(), gate.close(), disconnected]);
  assert.throws(() => gate.enable(), /Cannot enable/);
});

test('closing a disabled return gate prevents any later activation', async () => {
  const gate = await createReturnGate(1);
  await gate.close();
  assert.throws(() => gate.enable(), /Cannot enable/);
  assert.equal(gate.forwarded, 0);
});

async function openGate(t) {
  const target = createServer();
  target.listen({ host, port: 0, exclusive: true });
  await once(target, 'listening');
  t.after(() => target.close());
  const gate = await createReturnGate(target.address().port);
  t.after(() => gate.close());
  await gate.enable();

  async function dial() {
    const accepted = once(target, 'connection');
    const client = connect({ host, port: gate.port });
    t.after(() => client.destroy());
    const [peer] = await accepted;
    t.after(() => peer.destroy());
    const ready = once(peer, 'data');
    client.write('ready');
    await ready;
    return { client, peer };
  }
  return { gate, dial };
}

async function rejectReplacement(gate) {
  const extra = connect({ host, port: gate.port });
  extra.on('error', () => extra.destroy());
  await new Promise(resolve => extra.once('close', resolve));
  assert.equal(gate.forwarded, 1);
}

test('one outbound pause preserves inbound traffic and resumes the same link once', { timeout: 5000 }, async t => {
  const { gate, dial } = await openGate(t);
  const { client, peer } = await dial();
  assert.equal(gate.outboundPaused, false);
  assert.throws(() => gate.resumeOutbound());
  gate.pauseOutbound();
  assert.equal(gate.outboundPaused, true);
  assert.throws(() => gate.pauseOutbound());
  const outbound = once(peer, 'data');
  let delivered = false;
  peer.once('data', () => { delivered = true; });
  client.write('pending');
  const inbound = once(client, 'data');
  peer.write('inbound');
  assert.equal((await inbound)[0].toString(), 'inbound');
  await rejectReplacement(gate);
  await delay(40);
  assert.equal(delivered, false);

  gate.resumeOutbound();
  assert.equal(gate.outboundPaused, false);
  assert.equal((await outbound)[0].toString(), 'pending');
  assert.equal(gate.forwarded, 1);
  assert.throws(() => gate.resumeOutbound());
  assert.throws(() => gate.pauseOutbound());
});

test('discarding the paused stream loses its queued data and permits a fresh link', { timeout: 5000 }, async t => {
  const { gate, dial } = await openGate(t);
  assert.throws(() => gate.discardOutbound());
  const { client, peer } = await dial();
  const received = [];
  peer.on('data', bytes => received.push(bytes));
  const closed = Promise.all([client, peer].map(s => new Promise(resolve => {
    s.once('close', resolve);
    s.on('error', () => s.destroy());
  })));
  gate.pauseOutbound();
  client.write('queued');
  const inbound = once(client, 'data');
  peer.write('peer');
  await inbound;
  gate.discardOutbound();
  await closed;
  assert.deepEqual(received, []);
  assert.equal(gate.outboundPaused, false);
  assert.throws(() => gate.resumeOutbound());
  assert.throws(() => gate.discardOutbound());
  const next = await dial();
  const fresh = once(next.peer, 'data');
  next.client.write('fresh');
  assert.equal((await fresh)[0].toString(), 'fresh');
  assert.equal(gate.forwarded, 2);
  assert.throws(() => gate.pauseOutbound());
});

test('a disconnected paused link cannot be replaced or resumed', { timeout: 5000 }, async t => {
  const { gate, dial } = await openGate(t);
  const { client, peer } = await dial();
  gate.pauseOutbound();
  const disconnected = once(client, 'close');
  peer.destroy();
  await disconnected;
  assert.throws(() => gate.resumeOutbound());
  await rejectReplacement(gate);
  assert.equal(gate.outboundPaused, true);
  assert.throws(() => gate.resumeOutbound());
});

test('outbound control rejects missing, ambiguous and closing links', { timeout: 5000 }, async t => {
  const { gate, dial } = await openGate(t);
  assert.throws(() => gate.pauseOutbound());
  await dial();
  const { client, peer } = await dial();
  assert.throws(() => gate.pauseOutbound());
  assert.equal(gate.outboundPaused, false);
  const disconnected = once(client, 'close');
  peer.destroy();
  await disconnected;
  gate.pauseOutbound();
  const closing = gate.close();
  assert.throws(() => gate.resumeOutbound());
  await closing;
});
