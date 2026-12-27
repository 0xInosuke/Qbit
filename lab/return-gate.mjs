// Hold the restarted daemon's only outbound peer offline until its wallet
// has restored the pending transaction. The VM target remains the TLS edge.
import { once } from 'node:events';
import { connect, createServer } from 'node:net';

const local = '127.0.0.1';

export async function createReturnGate(targetPort) {
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new RangeError('Expected a private peer port');
  }

  const sockets = new Set();
  const links = new Set();
  let forwarded = 0, opening, closing;
  let held, pauseUsed = false;

  function track(socket) {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    return socket;
  }

  function forward(client) {
    track(client);
    if (closing || held || client.localAddress !== local || client.remoteAddress !== local) {
      client.destroy();
      return;
    }
    forwarded++;
    const peer = track(connect({ host: local, localAddress: local, family: 4, port: targetPort }));
    const link = { client, peer };
    links.add(link);
    function disconnect() {
      links.delete(link);
      client.destroy();
      peer.destroy();
    }
    client.once('close', disconnect);
    peer.once('close', disconnect);
    peer.once('connect', () => {
      client.pipe(peer);
      peer.pipe(client);
    });
  }

  function onlyOpenLink() {
    const [link] = links;
    if (closing || links.size !== 1 || link.client.readyState !== 'open' || link.peer.readyState !== 'open') {
      throw new Error('Expected one open return link');
    }
    return link;
  }

  // Apply stream backpressure in one direction. Keep the held link pinned
  // even after a disconnect so a reconnect cannot stand in for the original.
  function pauseOutbound() {
    if (pauseUsed) throw new Error('Outbound pause already used');
    held = onlyOpenLink();
    pauseUsed = true;
    held.client.unpipe(held.peer);
    held.client.pause();
  }

  function resumeOutbound() {
    if (!held || onlyOpenLink() !== held) throw new Error('No matching paused return link');
    held.client.pipe(held.peer);
    held = undefined;
  }

  // Discard both halves without draining queued data, even if Core
  // has already closed its half while disabling networking.
  function discardOutbound() {
    if (closing || !held) throw new Error('No paused stream to discard');
    held.client.destroy();
    held.peer.destroy();
    held = undefined;
  }

  async function listen(port, accept) {
    const server = createServer({ pauseOnConnect: true }, accept);
    server.listen({ host: local, port, exclusive: true });
    await once(server, 'listening');
    return server;
  }

  // Never change the handler on a live listener. Closing the original
  // listener drops even handshakes still queued in the kernel at enable.
  const blocker = await listen(0, socket => track(socket).destroy());
  const { port } = blocker.address();
  if (port === targetPort) {
    blocker.close();
    throw new Error('Peer port unavailable');
  }

  function enable() {
    if (opening || closing) throw new Error('Cannot enable the return gate twice or after close');
    blocker.close();
    opening = listen(port, forward);
    return opening.then(() => undefined);
  }

  function close() {
    closing ??= (async () => {
      const server = opening ? await opening.catch(() => null) : blocker;
      const stopped = server && new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await stopped;
    })();
    return closing;
  }

  return {
    port, enable, close, pauseOutbound, resumeOutbound, discardOutbound,
    get forwarded() { return forwarded; },
    get outboundPaused() { return Boolean(held); },
  };
}
