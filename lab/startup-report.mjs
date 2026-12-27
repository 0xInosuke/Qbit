// Observe only this launch. The launcher still owns the child and its cleanup.
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { resolve } from 'node:path';

const launches = new AsyncLocalStorage();
// Node emits the start event even if exec fails and there is no end event.
const spawning = tracingChannel('child_process.spawn').start;
const failures = new WeakMap();
const signals = new Set([
  'SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE',
]);

// Project known launcher errors onto a fixed vocabulary. Never persist an
// exception, subprocess arguments or RPC contents in a guest event.
function classify(error, child, ambiguous) {
  if (ambiguous) return ['unknown', 'multiple-launches'];
  if (error.message === 'Invalid loopback profile') return ['prepare', 'invalid-profile'];
  if (error.message === 'No available loopback port' || error.code === 'EADDRINUSE') {
    return ['prepare', 'port-unavailable'];
  }
  if (!child) return ['prepare', 'unobserved'];
  if (child.pid === undefined) {
    if (error.code === 'ENOENT') return ['spawn', 'not-found'];
    if (error.code === 'EACCES') return ['spawn', 'permission-denied'];
    return ['spawn', 'spawn-failed'];
  }
  switch (error.message) {
    case 'P2P daemon exited before readiness': return ['readiness', 'early-exit'];
    case 'Timed out waiting for loopback P2P startup': return ['readiness', 'timeout'];
    case 'Unsafe RPC cookie':
    case 'Invalid RPC cookie': return ['readiness', 'credential-check'];
    case 'Local RPC unavailable': return ['readiness', 'rpc-unavailable'];
    case 'Unexpected RPC reply':
    case 'Missing RPC result': return ['readiness', 'rpc-response'];
    case 'Local RPC refused getnetworkinfo': return ['readiness', 'rpc-refused'];
    case 'Local RPC refused getblockchaininfo':
    case 'Local RPC refused getblockhash':
    case 'Local RPC refused help': return ['profile', 'rpc-refused'];
    case 'Cannot identify isolated miner process': return ['profile', 'child-mismatch'];
    default: return error.code === 'ERR_ASSERTION' ? ['profile', 'assertion'] : ['unknown', 'other'];
  }
}

function snapshot(error, children) {
  const child = children.length === 1 ? children[0] : undefined;
  const [phase, category] = classify(error, child, children.length > 1);
  const code = child?.exitCode;
  const signal = child?.signalCode;
  return Object.freeze({
    phase, category,
    exitCode: Number.isInteger(code) && code >= 0 && code <= 255 ? code : null,
    signal: signals.has(signal) ? signal : null,
    // A timeout may itself cause the launcher to terminate a healthy process.
    shutdownRequested: child?.killed ?? null,
  });
}

export async function observeStartup(binary, launch) {
  const executable = resolve(binary);
  const children = [];
  function capture(event) {
    if (launches.getStore() !== children) return;
    const child = event?.process;
    if (child instanceof ChildProcess && child.spawnfile === executable) children.push(child);
  }
  spawning.subscribe(capture);
  try {
    return await launches.run(children, launch);
  } catch (error) {
    if (error instanceof Error) failures.set(error, snapshot(error, children));
    throw error;
  } finally {
    spawning.unsubscribe(capture);
  }
}

export function startupFailure(error) {
  const startup = failures.get(error);
  return startup ? { startup } : {};
}
