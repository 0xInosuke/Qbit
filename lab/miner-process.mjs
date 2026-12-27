// Fault injection for a disposable, inbound-only loopback miner. Keep the
// existing launcher responsible for daemon configuration and normal shutdown.
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { lstatSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startP2P } from '../core/p2p-node.mjs';

const launches = new AsyncLocalStorage();
const spawned = tracingChannel('child_process.spawn').end;

export async function startMiner(binary,dir,port) {
  const executable = resolve(binary);
  const data = resolve(dir);
  const candidates = [];
  // startP2P awaits an RPC port before spawning. Isolate overlapping launches
  // even when two labs use the same binary and the same port at different times.
  function observe(event) {
    if (launches.getStore() === candidates && event?.process instanceof ChildProcess)
      candidates.push(event.process);
  }
  let node;
  spawned.subscribe(observe);
  try {
    node = await launches.run(candidates,()=>startP2P(executable,data,{port}));
  } finally {
    spawned.unsubscribe(observe);
  }

  const [child] = candidates;
  // Fail closed on launcher changes, extra arguments (including peers), or
  // ambiguous capture. Only the original launcher may clean up in that case.
  const expected = [executable,'-regtest','-noconf','-nosettings','-server',
    '-checkblockindex=0','-acceptnonstdtxn=0','-datadir='+data,
    '-rpcbind=127.0.0.1','-rpcallowip=127.0.0.1','-rpcport='+node.port,
    '-rpccookiefile='+join(data,'regtest','.cookie'),'-qbitport='+port];
  if (candidates.length !== 1 || child.spawnfile !== executable ||
      !isDeepStrictEqual(child.spawnargs,expected) || node.p2pPort !== port) {
    await node.shutdown();
    throw new Error('Cannot identify isolated miner process');
  }

  let requested = false;
  async function killForTest() {
    if (requested || child.killed || child.exitCode !== null || child.signalCode !== null)
      throw new Error('Miner is already stopping or stopped');
    // A killed Core cannot remove its temporary RPC credential. A subsequent
    // readiness probe could read it just before the new daemon rotates it.
    const cookie = join(data,'regtest','.cookie');
    const before = lstatSync(cookie,{bigint:true});
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o077n))
      throw new Error('Unexpected miner cookie');
    requested = true;
    // Install the close/error listeners before signaling. A failed kill can
    // emit an error synchronously as well as returning false.
    const closed = once(child,'close').catch(()=>[]);
    try {
      if (!child.kill('SIGKILL')) throw new Error('Miner did not accept SIGKILL');
      const [code,signal] = await closed;
      if (code !== null || signal !== 'SIGKILL' || child.signalCode !== signal)
        throw new Error('Unexpected miner termination');
      // The lab owns this private directory exclusively. Never remove a
      // replacement file, or touch any wallet, chain or mempool data.
      const after = lstatSync(cookie,{bigint:true,throwIfNoEntry:false});
      if (after) {
        if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev ||
            after.ctimeNs !== before.ctimeNs) throw new Error('Miner cookie changed');
        unlinkSync(cookie);
      }
      return signal;
    } catch (error) {
      await node.shutdown();
      throw error;
    }
  }
  return {...node,killForTest};
}
