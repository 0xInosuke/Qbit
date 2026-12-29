// Three disposable JavaScript peers. Mining and one-shot pulls run at startup.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadChain } from '../store.mjs';
import { createWallet } from '../wallet.mjs';

const cli = fileURLToPath(new URL('../peer.mjs', import.meta.url));
const cancel = new AbortController();
const interrupt = () => cancel.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

function bounded(value, max) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new Error('Invalid limit');
  return Number(value);
}

function checkState(actual, expected) {
  if (actual.height !== expected.height || actual.tip !== expected.tip ||
      String(actual.work) !== String(expected.work)) throw new Error('Divergence');
}

async function run(rounds, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'qbit-stability-'));
  const files = [0, 1, 2].map(i => join(dir, i + '.json'));
  const peers = new Map();

  async function status(i) {
    const { child, port } = peers.get(i);
    const response = await fetch('http://127.0.0.1:' + port + '/status', {
      signal, redirect: 'error', headers: { Connection: 'close' },
    });
    if (!response.ok) throw new Error('Status unavailable');
    const state = await response.json();
    if (state.pid !== child.pid || state.port !== port) throw new Error('Unexpected peer');
    return state;
  }

  async function start(i, ...args) {
    signal.throwIfAborted();
    const child = spawn(process.execPath, [cli, '--file', files[i], '--port', '0', ...args], {
      cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const peer = { child };
    peers.set(i, peer);
    peer.closed = new Promise(resolve => child.once('close', code => {
      if (!peer.stopping) cancel.abort();
      resolve(code);
    }));
    child.once('error', interrupt);
    const lines = createInterface({ input: child.stdout });
    const [line] = await once(lines, 'line', { signal });
    const ready = JSON.parse(line);
    if (ready.pid !== child.pid || !Number.isInteger(ready.port) ||
        ready.port < 1 || ready.port > 65535) throw new Error('Invalid readiness');
    peer.port = ready.port;
    const state = await status(i);
    checkState(state, ready);
    return state;
  }

  async function stop(i) {
    const peer = peers.get(i);
    peer.stopping = true;
    peer.child.kill('SIGTERM');
    const timer = setTimeout(() => peer.child.kill('SIGKILL'), 2000);
    try {
      return await peer.closed;
    } finally {
      clearTimeout(timer);
      peers.delete(i);
    }
  }

  try {
    const address = createWallet().address;
    let previous = await start(0, '--init');
    for (const i of [1, 2]) checkState(await start(i, '--init'), previous);
    for (let round = 0; round < rounds; round++) {
      const offline = round % 3, miner = (round + 1) % 3, follower = (round + 2) % 3;
      if (await stop(offline) !== 0 || await stop(miner) !== 0) throw new Error('Stop failed');
      const next = await start(miner, '--mine', address);
      if (next.height !== previous.height + 1 || next.tip === previous.tip ||
          BigInt(next.work) <= BigInt(previous.work)) throw new Error('No progress');

      if (await stop(follower) !== 0) throw new Error('Stop failed');
      checkState(await start(follower, '--pull', String(next.port)), next);
      checkState(loadChain(files[offline]), previous);
      await start(offline, '--pull', String(peers.get(follower).port));
      for (const i of [0, 1, 2]) checkState(await status(i), next);
      previous = next;
    }
  } finally {
    const codes = await Promise.all([...peers.keys()].map(stop));
    await rm(dir, { recursive: true, force: true });
    if (codes.some(code => code !== 0)) throw new Error('Stop failed');
  }
  signal.throwIfAborted();
  return { peers: 3, rounds, recoveries: rounds };
}

let deadline;
try {
  const { values } = parseArgs({ options: {
    rounds: { type: 'string', default: '3' },
    'timeout-ms': { type: 'string', default: '60000' },
  } });
  deadline = AbortSignal.timeout(bounded(values['timeout-ms'], 300000));
  const signal = AbortSignal.any([cancel.signal, deadline]);
  console.log(JSON.stringify(await run(bounded(values.rounds, 30), signal)));
} catch {
  const outcome = deadline?.aborted ? 'timed out' : cancel.signal.aborted ? 'stopped' : 'failed';
  console.error('Peer stability exercise ' + outcome + '.');
  process.exitCode = 1;
}
