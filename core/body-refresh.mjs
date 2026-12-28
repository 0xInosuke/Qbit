// Extend the private relay's cancellation window up to the first body byte.
// The existing client still owns peer selection, framing, timeouts and decoding.
import { requestBlocks, StaleLocatorError } from './relay-transport.mjs';

export async function requestFreshBlocks(link, host, port, locator, superseded) {
  // The puller makes at most one retry and gives it no cancellation signal.
  if (!superseded) return requestBlocks(link, host, port, locator);

  let pending;
  let cancelled = false;
  let failed = false;

  function cancelUnstartedBody() {
    if (!pending || failed) return;
    const { reply, signal } = pending;
    if (signal.aborted || reply.destroyed || reply.complete || reply.readableEnded) return;
    // A chunk may be queued in the stream or already consumed by the decoder.
    // In either case finish the original page and account for all its bytes.
    if (reply.readableLength !== 0 || reply.readableDidRead !== false) return;
    cancelled = true;
    reply.destroy();
  }

  function refresh() {
    // Let the transport reject malformed headers first, even when the tip
    // changes in the same turn as the response callback.
    if (pending) queueMicrotask(cancelUnstartedBody);
  }

  const observed = {
    host: link.host,
    forPeer(address) {
      const peer = link.forPeer(address);
      return {
        get(options, accept) {
          const request = peer.get(options, reply => {
            accept(reply);
            pending = { reply, signal: options.signal };
          });
          request.once('error', () => { failed = true; });
          return request;
        },
      };
    },
  };

  superseded.addEventListener('abort', refresh, { once: true });
  try {
    return await requestBlocks(observed, host, port, locator, superseded);
  } catch (error) {
    if (cancelled) throw new StaleLocatorError();
    throw error;
  } finally {
    pending = undefined;
    superseded.removeEventListener('abort', refresh);
  }
}
