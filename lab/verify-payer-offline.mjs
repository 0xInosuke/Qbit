// Replay public observations without connecting to a running node.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = path => new URL('../' + path, import.meta.url);
const read = path => JSON.parse(readFileSync(file(path)));
const hash = path => createHash('sha256').update(readFileSync(file(path))).digest('hex');
const daemon = read('evidence/v0.9/guard.json').daemonSHA256;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts = { A: '10.17.17.1', B: '10.17.17.2', C: '10.17.17.3' };
const sources = [
  'lab/cluster.py', 'lab/accept.py', 'lab/partition.py', 'lab/receive.py', 'lab/payer-offline.py',
  'lab/partition-guest.mjs', 'lab/payer-offline-guest.mjs', 'link.mjs', 'core/p2p-node.mjs',
  'core/qbit-p2p-32.1.patch', 'core/reannounce.mjs', 'core/wire-links.mjs',
];
const vmSources = ['lab/mesh.py', 'lab/native-init.sh', 'lab/archive.py', 'lab/create-mesh.mjs'];
const recoverySources = ['lab/interrupt-recovery.mjs', 'lab/payer-resume.mjs'];
// The controller and guest at e3000db produced the reports for dev.9–15.
// Select this profile only through the historical verifier.
const historicalSources = new Map([
  ['lab/payer-offline.py', '334c8171825f91dc58d31b3be13dc6337f61bb0bbdb1dfbbbd65b1dac5f3f1e8'],
  ['lab/payer-offline-guest.mjs', 'e28a13c73e931bf95832a6c53db6d00d575591d3df3a82612c7fdef344c44ac4'],
]);
const recovery = [
  'preflight', 'startup', 'connection', 'download', 'inclusion',
  'wallet-load', 'accounting', 'ledger', 'status',
];
const amount = 700_000_000;
const fee = 2_910;
const change = 5_000_000_000 - amount - fee;
const hex = /^[0-9a-f]{64}$/;

function positive(value) {
  assert.ok(Number.isSafeInteger(value) && value > 0);
  return value;
}

function payer(confirmed) {
  return { locked: true, reserve: 14, pendingSats: confirmed ? 0 : change, spendableSats: confirmed ? change : 0 };
}

function receiver(confirmed) {
  return { locked: true, confirmations: Number(confirmed),
    spendableSats: confirmed ? amount : 0, pendingSats: confirmed ? 0 : amount };
}

function replay(report, vm, historical) {
  const { started_utc, completed_utc, events } = report;
  for (const time of [started_utc, completed_utc]) {
    assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
    assert.equal(new Date(time).toISOString().slice(0, 19), time.slice(0, 19));
  }
  assert.ok(Date.parse(started_utc) < Date.parse(completed_utc));
  assert.equal(typeof vm, 'boolean');
  const paths = [...sources, ...(vm ? vmSources : []), ...(historical ? [] : recoverySources)];
  const digest = path => historical && historicalSources.has(path) ? historicalSources.get(path) : hash(path);
  assert.deepEqual(report, {
    result: 'pass', started_utc, completed_utc, events, daemon_sha256: daemon,
    source_sha256: Object.fromEntries(paths.map(path => [path, digest(path)])),
    ...(vm ? {
      topology: 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet',
      all_guests_powered_off: true,
    } : { topology: 'Three local processes, native loopback P2P', clean_shutdown: true }),
  });
  assert.ok(Array.isArray(events) && events.length === 22);
  const boots = {};
  const tips = new Map([[0, genesis]]);
  const identity = id => vm ? { id, boot: boots[id] } : { id };
  let index = 0;

  function take(id, event, height, pending, links, extra = {}) {
    const row = events[index++];
    assert.match(row.tip, hex);
    if (!tips.has(height)) tips.set(height, row.tip);
    // Startup and teardown can race peer negotiation. The relay, crash,
    // confirmation and recovery checkpoints always pin exact connections.
    const allowed = id === 'B' ? ['A', 'C'] : ['B'];
    assert.ok(Number.isInteger(row.connections) && row.connections >= 0 && row.connections <= allowed.length);
    const network = { connections: links?.length ?? row.connections, networkactive: true };
    if (vm) {
      const channels = row.channels;
      assert.ok(Array.isArray(channels) && new Set(channels).size === channels.length);
      assert.ok(channels.every(ip => allowed.some(peer => ip === hosts[peer])));
      if (links) assert.deepEqual(channels.toSorted(), [...links].map(peer => hosts[peer]).sort());
      network.channels = channels;
    }
    assert.deepEqual(row, {
      ...identity(id), event, height, pending, tip: tips.get(height),
      chainwork: (2 * (height + 1)).toString(16).padStart(64, '0'), ...network, ...extra,
    });
  }

  const { recipient } = events[2];
  assert.match(recipient, /^qbcrt1z[ac-hj-np-z02-9]{58}$/);
  for (const id of 'BAC') {
    const { node, kernel, boot, endpoint } = events[index];
    assert.match(node, /^v24\.\d+\.\d+$/);
    assert.match(kernel, /^\d+\.\d+\.[a-zA-Z0-9._+-]+$/);
    if (vm) {
      assert.match(boot, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      boots[id] = boot;
    } else {
      assert.ok(positive(endpoint) <= 65535);
    }
    take(id, 'ready', 0, 0, undefined, {
      node, kernel, core: 320100, ...(id === 'C' && { recipient }),
      ...(vm ? { ip: hosts[id], peers: Object.values(hosts).filter(ip => ip !== hosts[id]), offline: false }
        : { endpoint }),
    });
  }
  take('A', 'fund', 101, 0);
  for (const id of 'ABC') take(id, 'connected', 101, 0, id === 'B' ? 'AC' : 'B');

  const { txid, signedDigest, input, txSentBytes } = events[index];
  const signed = { txid, signedDigest };
  const outgoing = { ...signed, input, txReceivedBytes: 0 };
  const bytes = positive(events[index + 3].txSentBytes);
  assert.ok(txSentBytes === 0 || txSentBytes === bytes);
  take('A', 'pay ' + recipient, 101, 1, 'B', {
    ...outgoing, txSentBytes, amountSats: amount, feeSats: fee, vsize: 1455, balance: payer(false),
  });
  take('C', 'pending', 101, 1, 'B', {
    ...signed, txSentBytes: 0, txReceivedBytes: bytes, wallet: receiver(false),
  });
  take('B', 'pending', 101, 1, 'AC', { ...signed, txSentBytes: bytes, txReceivedBytes: bytes });
  take('A', 'pending', 101, 1, 'B', { ...outgoing, txSentBytes: bytes, balance: payer(false) });

  const crash = events[index++];
  assert.deepEqual(crash, {
    ...identity('A'), event: 'crash', lastTip: tips.get(101), utxoHash: crash.utxoHash,
    signal: 'SIGKILL', noDump: true, ...(!historical && { cookieCleared: true }),
  });
  take('B', 'one-peer', 101, 1, 'C');
  take('B', 'confirm', 102, 0, 'C');
  const { utxoHash } = events[index];
  const verified = { txid, utxoHash, verified: true };
  function audit(links) {
    const details = { ...verified, oldInputOnChain: false, creditedOnChain: true };
    take('B', 'audit 102', 102, 0, links, details);
    take('C', 'audit 102', 102, 0, 'B', { ...details, wallet: receiver(true) });
  }
  audit('C');
  take('A', 'resume', 102, 0, 'B', {
    ...verified, ...outgoing, balance: payer(true), txSentBytes: 0,
    loadedAfterSync: true, blockBytes: positive(events[index].blockBytes),
    ...(!historical && { recovery }),
  });
  audit('AC');
  for (const id of 'CAB') take(id, 'halt', 102, 0, undefined, { daemonStopped: true });
  assert.equal(index, events.length);
  const ids = [txid, input, signedDigest, crash.utxoHash, utxoHash, tips.get(101), tips.get(102)];
  for (const value of ids) assert.match(value, hex);
  ids.push(recipient, ...Object.values(boots));
  assert.equal(new Set([genesis, ...ids]).size, ids.length + 1);
  return ids;
}

export function verifyPayerOffline(report, vm) {
  return replay(report, vm, false);
}

export function verifyHistoricalPayerOffline(report, vm) {
  return replay(report, vm, true);
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(hash('bin/qbitd-p2p'), daemon);
  const ids = [];
  for (let revision = 9; revision <= 15; revision++) {
    for (const mode of ['proc', 'vm']) {
      const report = read('evidence/v0.11-dev.' + revision + '/payer-' + mode + '.json');
      ids.push(...verifyHistoricalPayerOffline(report, mode === 'vm'));
    }
  }
  assert.equal(ids.length, new Set(ids).size);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified historical native payment relay and payer recovery in dev.9 through dev.15.');
}
