// Loaded only by the disposable receiver VM in the interrupted-write trial.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const dir = '/data/regtest';
const name = 'relay-checkpoints.json';
const path = dir + '/' + name;
const digest = data => createHash('sha256').update(data).digest('hex');

export function inspectCheckpoint(tip) {
  const saved = fs.readFileSync(path);
  const state = JSON.parse(saved);
  const files = fs.readdirSync(dir).filter(file => file.startsWith(name + '.'));
  assert.equal(files.length, 1);
  const partial = fs.readFileSync(dir + '/' + files[0]);
  // Reconstruct the intended replacement from the previous record. Only
  // the live source and C have progressed since the last completed round.
  const next = JSON.parse(saved);
  next.tip = next.peers[0][1] = tip;
  const full = Buffer.from(JSON.stringify(next));
  assert.deepEqual(partial, full.subarray(0, Math.floor(full.length / 2)));
  assert.throws(() => JSON.parse(partial), SyntaxError);
  return { tip: state.tip, peers: state.peers, digest: digest(saved),
    partialDigest: digest(partial), partialBytes: partial.length, fullBytes: full.length };
}

export async function interruptWrite(rpc, boot, poll) {
  const { blocks: height, bestblockhash: tip, chainwork } = await rpc('getblockchaininfo');
  assert.equal(height, 33);
  const { size: pending } = await rpc('getmempoolinfo');
  const { hash_serialized_3: utxoHash } = await rpc('gettxoutsetinfo', 'hash_serialized_3');
  // Split only the next real checkpoint write. Make the fragment observable
  // after journal replay and park before close/rename until the host kills QEMU.
  const write = fs.writeFileSync;
  fs.writeFileSync = (fd, data, ...args) => {
    if (typeof fd !== 'number' || !fs.readlinkSync('/proc/self/fd/' + fd).startsWith(path + '.')) {
      return write(fd, data, ...args);
    }
    assert.equal(JSON.parse(data).tip, tip);
    const bytes = Buffer.from(data);
    write(fd, bytes.subarray(0, Math.floor(bytes.length / 2)));
    fs.fsyncSync(fd);
    const parent = fs.openSync(dir, 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    const checkpoint = inspectCheckpoint(tip);
    const marker = { id: 'C', event: 'interrupt', boot, height, tip, chainwork, pending,
      utxoHash, ...poll, checkpoint };
    fs.writeSync(1, 'QBIT ' + JSON.stringify(marker) + '\n');
    process.kill(process.pid, 'SIGSTOP');
    throw new Error('Unexpected continuation of interrupted write');
  };
  syncBuiltinESMExports();
}
