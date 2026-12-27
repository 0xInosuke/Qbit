// Run the interrupted payer's checks in order. Expose only fixed phase and
// RPC names, never the rejected reply, wallet values or an exception message.
import assert from 'node:assert/strict';
import { waitFor } from '../core/p2p-node.mjs';

function kind(error) {
  if (error?.code === 'ERR_ASSERTION') return 'assertion';
  if (Number.isSafeInteger(error?.code)) return 'rpc-rejected';
  if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ABORT_ERR'].includes(error?.code)) return 'transport';
  if (typeof error?.message !== 'string') return 'unknown';
  if (error.message.startsWith('Timed out waiting for ')) return 'timeout';
  if (error.message === 'Local RPC unavailable') return 'rpc-unavailable';
  if (['Unexpected RPC reply', 'Missing RPC result'].includes(error.message)) return 'rpc-reply';
  if (['Unsafe RPC cookie', 'Invalid RPC cookie'].includes(error.message)) return 'credential';
  if (error.message === 'P2P daemon exited before readiness') return 'daemon-exit';
  return 'unknown';
}

class RecoveryFailure extends Error {
  constructor(phase, method, error) {
    super('Payer recovery failed');
    this.diagnostic = { phase, kind: kind(error) };
    if (method) this.diagnostic.method = method;
    // A transport error can have no guest frame. Keep only the known module
    // and line number, even when the stack contains local paths or RPC data.
    const frame = typeof error?.stack === 'string' &&
      error.stack.match(/\n\s+at [^\n]*\/(p2p-node|payer-resume|payer-offline-guest|interrupt-recovery)\.mjs:([1-9]\d{0,4}):\d+/);
    if (frame) this.diagnostic.location = frame[1] + ':' + frame[2];
  }
}

export function recoveryFailure(error) {
  return error instanceof RecoveryFailure ? error.diagnostic : { kind: kind(error) };
}

export async function resumePayer({ preflight, start, connected, inspect, status, txid }) {
  const recovery = [];
  let method;
  async function step(phase, run) {
    try {
      const result = await run();
      recovery.push(phase);
      return result;
    } catch (error) {
      throw new RecoveryFailure(phase, method, error);
    }
  }

  await step('preflight', preflight);
  const rpc = await step('startup', start);
  async function call(name, ...params) {
    method = name;
    const result = await rpc(name, ...params);
    method = undefined;
    return result;
  }
  await step('connection', connected);
  const blockBytes = await step('download', async () => {
    await waitFor('native block download', async () =>
      await call('getblockcount') === 102 && (await call('getmempoolinfo')).loaded);
    const peer = await connected();
    const bytes = (peer.bytesrecv_per_msg.block ?? 0) + (peer.bytesrecv_per_msg.cmpctblock ?? 0);
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0);
    return bytes;
  });
  const tip = await step('inclusion', async () => {
    assert.deepEqual(await call('listwallets'), []);
    assert.deepEqual(await call('getrawmempool'), []);
    const hash = await call('getbestblockhash');
    assert.deepEqual((await call('getblock', hash)).tx.slice(1), [txid]);
    return hash;
  });
  await step('wallet-load', async () => {
    assert.equal((await call('loadwallet', 'payer')).name, 'payer');
  });
  const payment = await step('accounting', async () => {
    const result = await inspect(true);
    assert.equal(result.txSentBytes, 0);
    return result;
  });
  const utxoHash = await step('ledger', async () => {
    assert.equal(await call('verifychain', 4, 0), true);
    const ledger = await call('gettxoutsetinfo', 'hash_serialized_3');
    assert.equal(ledger.bestblock, tip);
    assert.match(ledger.hash_serialized_3, /^[0-9a-f]{64}$/);
    return ledger.hash_serialized_3;
  });
  const final = await step('status', async () => {
    const state = await status();
    assert.deepEqual([state.height, state.tip, state.pending, state.connections, state.networkactive],
      [102, tip, 0, 1, true]);
    return state;
  });
  return { ...payment, ...final, blockBytes, loadedAfterSync: true, verified: true, utxoHash, recovery };
}
