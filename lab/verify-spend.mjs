// Reconcile both wallets and the miner's index from the public observations.
// Replay requires no RPC access, wallet backup or private key.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyDisconnectedRuns } from './verify-payer-resume.mjs';
import { verifyArchive as previous, verifyReceiverView } from './verify-receiver-view.mjs';

const file = path => readFileSync(new URL('../' + path, import.meta.url));
const daemon = JSON.parse(file('evidence/v0.9/guard.json')).daemonSHA256;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts = { A: '10.17.17.1', B: '10.17.17.2', C: '10.17.17.3' };
const sources = [
  'lab/spend.py', 'lab/spend-guest.mjs', 'lab/spend-index.mjs', 'lab/spend-ledger.mjs',
  'lab/cluster.py', 'lab/accept.py', 'lab/partition.py', 'link.mjs',
  'native/index.mjs', 'native/receipt.mjs', 'native/rpc.mjs', 'shared/rpc-transport.mjs',
  'wallet/receive.mjs', 'wallet/snapshot.mjs', 'wallet/rpc.mjs', 'wallet/requests.mjs',
  'wallet/reservations.mjs', 'core/wire-links.mjs', 'core/p2p-node.mjs', 'core/qbit-p2p-32.1.patch',
];
const guests = ['lab/mesh.py', 'lab/native-init.sh', 'lab/archive.py', 'lab/create-mesh.mjs'];
const hash = /^(?!0{64}$)[0-9a-f]{64}$/;
const addressPattern = /^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
const feeSats = 2_910;
// Core's per-message tx counter for one fixed one-input, two-output payment.
const wireBytes = 5_428;
// The private miner added a stable-tip reread in v0.12-dev.16. Older
// archives stop after their first observation at 105.
const singleReadIndex = '5854f477e3aae52585f81c4b5b1cc14a0c9c85d33cc91315181f650afffcb0fa';
// Before the second reorganization the host and guest stopped at 105.
// Their archived hashes only apply together, independently of index reads.
const singleFork = new Map([
  ['lab/spend.py', '95d811e954589350b695881e171dd61707693d6faf7c5d4579de811a8f24a10a'],
  ['lab/spend-guest.mjs', '0ee8f4bd3db7afb2a79906e965e5890cba4296c95d5652c22ad39af8c1dcc97f'],
]);
// The original two-fork guest stopped with the return pending at 106.
const displacement = new Map([
  ['lab/spend.py', '93a7ca8e2eb36a8662c9597fba70259be321d7665c9a852c74dd66df20007c24'],
  ['lab/spend-guest.mjs', 'ff4f6901ed62a02322290a583be9b3c42b3da45c63b8f228dec3056fb0c02f7c'],
]);
// The dev.23 and dev.24 guest stopped after the confirmation at 107.
const settlement = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', '8196ac16bd22b706208479615f7457cfde3011504923067cbb0b5a51f1a2b4c8'],
]);
// The dev.25 guest could extend 107 but could not replace it.
const advanced = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', 'aafae01eaec05ad4ea74fc9a6f6a63fc6681e9a761ba42991a41f2a2b46be286'],
]);
// The dev.26 guest stopped at 108 with the original return pending.
const stale = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', 'ecb5c8109047c501ac2e9c3fe793b0706612de27819a6693d73afe5ab2d93a57'],
]);
// The dev.27 and dev.28 guest could confirm the return at 109 but
// could not displace that block before the new reader started.
const resettled = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', '8f0638abe34343df7dd160c0615e9414f73ae9c65d021b6bc84bd960883fe863'],
]);
// The dev.29 guest observed the revoked receipt but stopped before the miner restart.
const revoked = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', '1079c74ad868ee88ab323885e893296321d57af52779ba3542f293d2e73a063c'],
]);

// The dev.30–32 guest followed the recovered return up to its inclusion at 111.
const poolRecovery = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', 'b2dff4b22096259b2b8719bb4f67c30f19c0d4a44130e40328f251bb392ebd0e'],
]);

// The dev.33 guest could observe displacement at 112 but could not mine 113.
const pendingRenewal = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', '294fa2fa2cbd47f98bc00aecd958e9219591354c399437cd5e78d5218d4a43ca'],
]);

// The dev.34 and dev.35 guest could confirm at 113 but could not extend it.
const reconfirmed = new Map([
  ['lab/spend.py', displacement.get('lab/spend.py')],
  ['lab/spend-guest.mjs', '3cf59884b8e0c5c9cd4c530836436b0fe7abd16379f9de3eb8d3a1b13471eaf1'],
]);

// Each entry is the first dev release with this driver and guest. Newer
// pairs retain earlier observations, so a prefix can name its minimum
// version without maintaining its own list of all later guest hashes.
const spendingPairs = new Map([
  [22, displacement], [23, settlement], [25, advanced], [26, stale], [27, resettled], [29, revoked],
  [30, poolRecovery], [33, pendingRenewal], [34, reconfirmed],
]);

export function archivedGuestVersion(sources) {
  for (const [version, pair] of spendingPairs) {
    if ([...pair].every(([path, value]) => sources?.[path] === value)) return version;
  }
}

export function checkSpendingGuest(sources, minimum) {
  if (archivedGuestVersion(sources) >= minimum) return;
  for (const path of ['lab/spend.py', 'lab/spend-guest.mjs']) {
    assert.equal(sources?.[path], createHash('sha256').update(file(path)).digest('hex'), path);
  }
}

export function hasDisplacementPair(sources) {
  return archivedGuestVersion(sources) === 22;
}

export function hasSettlementPair(sources) {
  return archivedGuestVersion(sources) === 23;
}

export function hasAdvancedPair(sources) {
  return archivedGuestVersion(sources) === 25;
}

export function hasStalePair(sources) {
  return archivedGuestVersion(sources) === 26;
}

export function hasResettledPair(sources) {
  return archivedGuestVersion(sources) === 27;
}

// The dev.23 archive predates the optional return fork. Pin all four
// changed inputs together and never mix old and new experiment modules.
const archived = new Map([
  ['lab/spend.py', 'a072c86dff27c5eff3ea84d4218cd84b0c85c79d6f7f8b5d9652f76d8881ee18'],
  ['lab/spend-guest.mjs', 'b12497a73554098c295210a8df090206de155afb72ad62b57e2ac559992f02bb'],
  ['lab/spend-index.mjs', '89618dc02a1b44a247e2a064bd400635e565e067e1349b9310aa6fc039951e83'],
  ['lab/spend-ledger.mjs', '104cd9e959d47459e270e50049d3f63d52a76c429b918bcc943933870067c210'],
]);

const forkArchive = new Map([
  ['lab/spend.py', 'a4b48a9e9b77f9e59cb829ecd797bddf5ef22a317a3190a6f4e2e589cd70f8dc'],
  ['lab/spend-guest.mjs', '4f5dd607869b4c5f781de59a7a176cf8b8837cf72393ec1e24ce2882831e5daa'],
]);
// The restart suites through dev.4 used a gate without outbound pausing.
const originalGate = ['lab/return-gate.mjs', 'fc267a69ca3f8a7569fdfa09d3478c0cb20f55e3a1db305dc5c6627742b46e46'];
const resumeArchive = new Map([
  originalGate,
  ['lab/spend.py', 'a66975c71b388591edb0f53a8c567e841954e404ad160b1fdeb8677874a412f8'],
  ['lab/spend-guest.mjs', '7efa4603347ceaf8352fd7537f7902da2b73154efed366c3f52dd3bf6eb90647'],
]);
const twiceArchive = new Map([
  originalGate,
  ['lab/spend.py', 'f66f89a351e5f11f7580c7cb138b25209a6f9ed61ee1ec630cce2ba4a2696c8b'],
  ['lab/spend-guest.mjs', 'fe54341e8b98cbe049bc61c00bb03c0f95a8d7dd2c153a26d0120eca2bc3b534'],
]);
// The original empty-miner experiment made a retry decision from a single
// observation. Only that exact source set may omit the second check.
const relayArchive = new Map([
  originalGate,
  ['lab/spend.py', '2c7135202151ef9381fd50108be4695dc63440c9cfe77d9b4d7af5ef318020df'],
  ['lab/spend-guest.mjs', '001606d8bb89795c1b5bcae7734d05b6374680c60c1127054a42914bce706a62'],
  ['lab/return-relay.mjs', '47322b8bc00a5825b7bcc11edd19570d0e2d45ca3dba9fb1051dae7dc999a219'],
]);
const lateArchive = new Map([
  originalGate,
  ['lab/spend.py', '6a0b349a90114055ba235141532fef80a338b97d38145d757b26b545cf5e7413'],
  ['lab/spend-guest.mjs', '51de833ca142089856880854fa3af9290ba4951e70eb5dbe0429bcd924646302'],
  ['lab/return-relay.mjs', 'cf6bf05f4e6d7dc3c9e509b20be4782a0558d8647e3537877214e7a5abcad1cc'],
]);
// Dev.5 and dev.6 share the pause-only gate, but only dev.6 could
// replace the connection after a transfer.
const pauseGate = ['lab/return-gate.mjs', 'd937cd9f3f991f98057d9cb96aa095b5045955a3bf019e7cfae2c94aec5e4d94'];
const replyArchive = new Map([
  pauseGate,
  ['lab/spend.py', '199cd5a721b56a9fa6b25ef182db71940fd5b79ec7f4392f803eff74df7b6d67'],
  ['lab/spend-guest.mjs', '7d020f353dcbc081250b3ff892654d856ad54db3821d2692c07893049089d324'],
  ['lab/return-relay.mjs', '8d85159d94baeaff4fc1e28788c00b4818b16cd075c17537adba2d6460d71572'],
]);
const reconnectArchive = new Map([
  pauseGate,
  ['lab/spend.py', '46c52c4533b668a1dbbbaf61280ef33fa1ab0380cdfa3edafd4eb6de5e2ae452'],
  ['lab/spend-guest.mjs', 'a7f05f5402be0c56014b278ff073823bfb61b7d131aef99de9df3e8147d67fbe'],
  ['lab/return-relay.mjs', 'ec24f17386dd1f881d36fad27947190db20a6acf9d7bf6e2d00f9cb4c71fed9b'],
]);
// Dev.7 discarded a paused connection only after a native call. It also
// retained two process controls from the earlier reconnect experiment.
const discardGate = ['lab/return-gate.mjs', '1d026ab683e8d5b5d9ff1a8e90ed891aaec1d36bad0656464d0f9dcbe4e16c8c'];
const dropArchive = new Map([
  discardGate,
  ['lab/spend.py', '4a0e0f1167bedeaf1703182fcde8af7d4a63c96e50e527e8baae643124ff3342'],
  ['lab/spend-guest.mjs', '6a1ddaf0b404ce97f68c7b4fadf92efdeb5a78a2907be021645cc07a9529e3ba'],
  ['lab/return-relay.mjs', '5e80d8324c3b5098e2f30c7ac9da5dec2ed1e4532489f99adcf2f999c195dbf8'],
]);
// Dev.8 reserved a retry until just before the replacement recheck.
// Its no-fallback process control also predates startup reporting.
const arrivalArchive = new Map([
  discardGate,
  ['lab/spend.py', 'b31ed77a8058ff2ce689252fd5090037ce9d603eb4a3099af15db770300b15f7'],
  ['lab/spend-guest.mjs', 'a9a29bef29da1c884be5610ff6ed23bb0f0d3287bb6a57cfb74a62786f63d749'],
  ['lab/return-relay.mjs', '03651fc8a7296377f9dd9b2439f0d6dfe2ed18271c1a47b9e9b91c73568f1194'],
]);
const recoverySources = ['lab/return-gate.mjs', 'lab/return-recovery.mjs', 'lab/interrupt-recovery.mjs'];
const relaySources = ['lab/miner-process.mjs', 'core/reannounce.mjs', 'lab/return-relay.mjs'];
const isolatedEvents = new Set([
  'disconnect', 'compete', 'cold', 'recovered', 'cold-again', 'recovered-again', 'isolate-payer',
  'return-disconnected', 'drop-return',
]);
const minerWithSender = new Set([
  'observe-relay', 'recheck-late', 'recheck-relay', 'receipt-pending', 'relay-received',
  'receipt-interrupted', 'receipt-recovered', 'observe-replacement', 'recheck-replacement', 'recheck-arrival',
]);

function checkReport(run, vm, revision) {
  assert.equal(typeof vm, 'boolean');
  const { started_utc, completed_utc, events } = run;
  for (const time of [started_utc, completed_utc]) {
    assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
    assert.ok(Number.isFinite(Date.parse(time)));
    assert.equal(new Date(time).toISOString().slice(0, 19), time.slice(0, 19));
  }
  assert.ok(Date.parse(started_utc) < Date.parse(completed_utc));
  assert.ok(Array.isArray(events) && events.every(row => row && typeof row === 'object'));
  const paths = [...sources, ...(vm ? guests : [])];
  if (!revision || revision.has('lab/return-gate.mjs')) paths.push(...recoverySources);
  if (!revision || revision.has('lab/return-relay.mjs')) paths.push(...relaySources);
  if (!revision) paths.push('lab/startup-report.mjs');
  const priorPair = !revision && [singleFork, ...spendingPairs.values()].find(pair =>
    pair.get('lab/spend-guest.mjs') === run.source_sha256?.['lab/spend-guest.mjs']);
  function digest(path) {
    if (revision?.has(path)) return revision.get(path);
    if (priorPair && priorPair.has(path)) return priorPair.get(path);
    if (path === 'lab/spend-index.mjs' && (revision || run.source_sha256?.[path] === singleReadIndex)) {
      return singleReadIndex;
    }
    return createHash('sha256').update(file(path)).digest('hex');
  }
  assert.deepEqual(run, {
    result: 'pass', started_utc, completed_utc, events, daemon_sha256: daemon,
    source_sha256: Object.fromEntries(paths.map(path => [path, digest(path)])),
    ...(vm ? {
      topology: 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet',
      all_guests_powered_off: true,
    } : { topology: 'Three local processes, native loopback P2P', clean_shutdown: true }),
  });
}

function payment(record, inputTxid, inputSats, address, amountSats) {
  assert.ok(record);
  const { txid, signedDigest, changeAddress } = record;
  for (const digest of [inputTxid, txid, signedDigest]) assert.match(digest, hash);
  for (const output of [address, changeAddress]) assert.match(output, addressPattern);
  return {
    txid, signedDigest, inputTxid, inputVout: 0, address, amountSats,
    changeAddress, changeSats: inputSats - amountSats - feeSats, feeSats, vsize: 1455,
  };
}

// Both wallet and index views refer to an active block or to no block.
// Never infer confirmation from reaching the height of a displaced block.
function paymentBlocks(height, pending, spend) {
  return {
    credit: height >= 102 ? 102 : null,
    spend: spend && pending === 0 ? height : null,
  };
}

// A paid request survives spending its output. Only the inventory follows
// the unspent coins, including each wallet's own pending change.
function wallet(id, height, pending, credit, spend, returning) {
  const payer = id === 'A';
  const { address, amountSats, txid } = payer ? returning : credit;
  const seen = !payer || Boolean(spend);
  const blocks = paymentBlocks(height, pending, spend);
  const minedAt = payer ? blocks.spend : blocks.credit;
  const confirmations = minedAt === null ? 0 : height - minedAt + 1;
  const status = confirmations ? 'confirmed' : seen ? 'pending' : 'waiting';
  const receive = {
    address, expectedSats: amountSats, status,
    confirmedSats: confirmations ? amountSats : 0, pendingSats: status === 'pending' ? amountSats : 0,
    payments: seen ? [{
      txid, vout: 0, amountSats, confirmations, status, blockHeight: minedAt,
    }] : [],
  };
  const change = payer ? credit.changeSats : spend?.changeSats ?? 0;
  const changePending = payer ? height === 101 : Boolean(pending);
  const spent = !payer && Boolean(spend);
  return {
    spendableSats: (changePending ? 0 : change) + (spent ? 0 : receive.confirmedSats),
    pendingSats: (changePending ? change : 0) + receive.pendingSats, receive,
  };
}

function explorer(height, pending, tips, credit, spend, peers) {
  const blocks = paymentBlocks(height, pending, spend);
  const settled = blocks.spend !== null;
  function receipt(tx, vout, minedAt) {
    if (!tx) return null;
    const confirmations = minedAt === null ? 0 : height - minedAt + 1;
    return {
      txid: tx.txid, vout, address: vout ? tx.changeAddress : tx.address,
      sats: vout ? tx.changeSats : tx.amountSats, confirmations,
      height: minedAt, blockHash: confirmations ? tips.get(minedAt) : null,
    };
  }
  const receivedSats = blocks.credit ? credit.amountSats : 0;
  const sentSats = settled ? credit.amountSats : 0;
  const change = settled ? spend.changeSats : 0;
  return {
    height, tip: tips.get(height), pending, peers, stale: false,
    txCount: height + (spend ? 3 : 2),
    readBlocks: height === 101 ? 102 : height === 104 ? 2 : 1 - pending,
    credit: receipt(credit, 0, blocks.credit),
    account: {
      address: credit.address, receivedSats, sentSats, balanceSats: receivedSats - sentSats,
      spendableSats: spend ? 0 : receivedSats, immatureSats: 0, txCount: spend ? 2 : 1,
      pendingSats: pending ? (spend ? -credit.amountSats : credit.amountSats) : 0,
    },
    returned: receipt(spend, 0, blocks.spend), change: receipt(spend, 1, blocks.spend),
    changeAccount: spend ? {
      address: spend.changeAddress, receivedSats: change, balanceSats: change, spendableSats: change,
      pendingSats: spend.changeSats - change, sentSats: 0, immatureSats: 0, txCount: 1,
    } : null,
  };
}

function traffic(id, spending, isolated) {
  // Core reports counters only for the sockets still open. The new
  // connection has no tx messages because both sides kept the payment.
  if (isolated) {
    const bytes = id === isolated ? 0 : wireBytes;
    return { txSentBytes: bytes, txReceivedBytes: bytes };
  }
  // A -> B -> C, followed by C -> B -> A. Each link carries exactly one
  // transaction per direction. Restoring C's wallet keeps its daemon alive.
  const reverse = spending ? wireBytes : 0;
  if (id === 'A') return { txSentBytes: wireBytes, txReceivedBytes: reverse };
  if (id === 'C') return { txSentBytes: reverse, txReceivedBytes: wireBytes };
  return { txSentBytes: wireBytes + reverse, txReceivedBytes: wireBytes + reverse };
}

// Standalone readers accept a complete historical revision. Each archive
// and the recovery suite explicitly select the revision they require.
function historicalSources(run) {
  const path = 'lab/spend.py';
  return [archived, forkArchive, resumeArchive, twiceArchive, relayArchive, lateArchive, replyArchive,
    reconnectArchive, dropArchive, arrivalArchive]
    .find(version => run.source_sha256?.[path] === version.get(path));
}

export function verifySpend(run, vm) {
  return replay(run, vm, null, historicalSources(run));
}

export function verifyForkSpend(run, vm, fork, archivedOnly = false) {
  assert.ok(fork === null || fork === 'A' || fork === 'C');
  const revision = archivedOnly ? forkArchive : historicalSources(run);
  assert.notEqual(revision, archived);
  return replay(run, vm, fork, revision);
}

export function verifyResumeSpend(run, vm, recovery = null) {
  assert.ok(recovery === null || recovery === 'pending' || recovery === 'confirmed');
  return replay(run, vm, 'A', resumeArchive, { recovery });
}

export function verifyTwiceSpend(run, vm, recovery, twice) {
  assert.ok(recovery === 'pending' || recovery === 'confirmed');
  assert.equal(typeof twice, 'boolean');
  return replay(run, vm, 'A', twiceArchive, { recovery, twice });
}

export function verifyCurrentSpend(run, vm, fork = null, recovery = null, twice = false) {
  assert.ok(fork === null || fork === 'A' || fork === 'C');
  assert.ok(recovery === null || (fork === 'A' && ['pending', 'confirmed'].includes(recovery)));
  assert.ok(typeof twice === 'boolean' && (!twice || recovery !== null));
  return replay(run, vm, fork, null, { recovery, twice });
}

export function verifyRelayControl(run, vm) {
  return replay(run, vm, 'A', relayArchive, { recovery: 'pending', twice: true });
}

export function verifyRelaySpend(run, vm, twice) {
  assert.equal(typeof twice, 'boolean');
  return replay(run, vm, 'A', relayArchive, { recovery: 'pending', twice, relay: true });
}

export function verifyLateRelay(run, vm, twice, controlled = false) {
  assert.equal(typeof twice, 'boolean');
  assert.equal(typeof controlled, 'boolean');
  return replay(run, vm, 'A', lateArchive, { recovery: 'pending', twice, relay: true, controlled });
}

export function verifyCurrentRelay(run, vm, twice, controlled = false) {
  assert.equal(typeof twice, 'boolean');
  assert.equal(typeof controlled, 'boolean');
  return replay(run, vm, 'A', null, { recovery: 'pending', twice, relay: true, controlled });
}

export function verifyLostReplySpend(run, vm, twice) {
  assert.equal(typeof twice, 'boolean');
  return replay(run, vm, 'A', null, { recovery: 'pending', twice, relay: true, lostReply: true });
}

export function verifyArchivedReplySpend(run, vm, twice, lostReply) {
  assert.equal(typeof twice, 'boolean');
  assert.equal(typeof lostReply, 'boolean');
  return replay(run, vm, 'A', replyArchive, { recovery: 'pending', twice, relay: true, lostReply });
}

export function verifyReconnectSpend(run, vm, twice) {
  assert.equal(typeof twice, 'boolean');
  return replay(run, vm, 'A', null, {
    recovery: 'pending', twice, relay: true, lostReply: true, reconnect: true,
  });
}

export function verifyArchivedReconnectSpend(run, vm, twice, reconnect) {
  assert.equal(typeof twice, 'boolean');
  assert.equal(typeof reconnect, 'boolean');
  return replay(run, vm, 'A', reconnectArchive, {
    recovery: 'pending', twice, relay: true, lostReply: true, reconnect,
  });
}

export function verifyRetainedSpend(run, mode) {
  assert.ok(mode === 'single' || mode === 'control');
  return replay(run, false, 'A', dropArchive, {
    recovery: 'pending', twice: mode === 'control', relay: true, lostReply: true, reconnect: mode === 'single',
  });
}

function dropSpend(run, vm, twice, decision, revision) {
  assert.equal(typeof twice, 'boolean');
  return replay(run, vm, 'A', revision, {
    recovery: 'pending', twice, relay: true, lostReply: true, drop: decision,
  });
}

export function verifyArchivedDropSpend(run, vm, twice, decision) {
  assert.ok(decision === 'reannounce' || (decision === 'hold' && twice));
  return dropSpend(run, vm, twice, decision, dropArchive);
}

export function verifyDropSpend(run, vm, twice, decision) {
  assert.ok(decision === 'reannounce' || (decision === 'hold' && twice));
  return dropSpend(run, vm, twice, decision, null);
}

export function verifyDeferredSpend(run, vm, twice) {
  return dropSpend(run, vm, twice, 'defer', null);
}

export function verifyArchivedArrivalSpend(run, vm, twice, decision) {
  assert.ok(['defer', 'reannounce', 'hold'].includes(decision));
  if (decision !== 'defer') assert.equal(twice, true);
  if (decision === 'hold') assert.equal(vm, false);
  return dropSpend(run, vm, twice, decision, arrivalArchive);
}

export function verifyRacingSpend(run, vm, twice) {
  return dropSpend(run, vm, twice, 'race', null);
}

function replay(run, vm, fork, revision, options = {}) {
  const {
    recovery = null, twice = false, relay = false, controlled = false, lostReply = false, reconnect = false,
    drop = null,
  } = options;
  checkReport(run, vm, revision);
  const { events } = run;
  const held = drop === 'hold';
  const deferred = drop === 'defer' || drop === 'race';
  let remainingMs = Date.parse(run.completed_utc) - Date.parse(run.started_utc);
  const first = events.find(row => row.event === 'credit-pending')?.credit;
  const second = events.find(row => row.event === 'spend-pending')?.spend;
  const credit = payment(first, first?.inputTxid, 5_000_000_000, events[2]?.recipient, 700_000_000);
  const returning = payment(second, credit.txid, credit.amountSats, events[1]?.returnAddress, 250_000_000);
  const tips = new Map([[0, genesis]]);
  const ledgers = new Map();
  const boots = {};
  const ports = new Set();
  const online = fork === 'A' ? 'C' : 'A';
  let position = 0;
  let replacement;

  function isolated(id, event) {
    return isolatedEvents.has(event) || (held && id === 'A' && event === 'halt');
  }

  function channelsFor(id, event) {
    if (id !== 'B') return isolated(id, event) ? [] : [hosts.B];
    if (event === 'sender-down' || event === 'still-down') return [hosts.A];
    if (event === 'remine' && recovery === 'confirmed') return [hosts.A];
    if (minerWithSender.has(event)) return [hosts.C];
    if (['ready', 'halt', 'miner-cold', 'miner-unlinked'].includes(event)) return [];
    if (fork && ['one-peer', 'mine-spend', 'first-confirmed'].includes(event)) return [hosts[online]];
    return [hosts.A, hosts.C];
  }

  function branch(id, height) {
    return {
      creditBlock: tips.get(102),
      block103: height === 103 ? tips.get(103) : replacement,
      block104: height === 103 ? null : tips.get(104),
      orphan: height > 103 && id !== fork ? tips.get(103) : null,
    };
  }

  function take(id, event, height, pending, extra = {}) {
    const row = events[position++];
    assert.ok(row, 'Missing ' + id + ' ' + event);
    assert.match(row.tip, hash);
    if (!tips.has(height)) tips.set(height, row.tip);
    const networkactive = !isolated(id, event);
    const channels = channelsFor(id, event);
    const noWallet = id === 'B' || event === 'cold' || event === 'cold-again';
    assert.deepEqual(row, {
      id, event, height, pending, tip: tips.get(height), connections: channels.length, networkactive,
      chainwork: (2 * (height + 1)).toString(16).padStart(64, '0'),
      ...(vm && { boot: boots[id], channels }),
      ...(noWallet ? { walletCount: 0 } : { walletLocked: true }), ...extra,
    }, id + ' ' + event);
  }

  function audit(order, event, height, pending, spend = null, extra = {}) {
    const utxoHash = events[position]?.utxoHash;
    assert.match(utxoHash, hash);
    if (!ledgers.has(height)) ledgers.set(height, utxoHash);
    assert.equal(utxoHash, ledgers.get(height));
    // Old link counters disappear on reconnect. An empty miner must fetch
    // one new copy from C before the payer's connection can reopen.
    const reset = recovery && ['recovered', 'recovered-again', 'reconfirmed'].includes(event);
    const relayed = relay && !reconnect && event === 'reconfirmed';
    const checkDebit = twice && (event === 'recovered-again' || event === 'reconfirmed');
    for (const id of order) {
      take(id, event, height, pending, {
        credit, spend, utxoHash, verified: true, onChain: height === 102 || height === 104, available: !spend,
        ...(reset ? relayTraffic(id, relayed) : traffic(id, Boolean(spend), height >= 103 && fork)),
        ...extra,
        ...(fork && height >= 103 && { branch: branch(id, height) }),
        ...(id === 'B' ? { index: explorer(height, pending, tips, credit, spend, channelsFor(id, event).length) }
          : { wallet: wallet(id, height, pending, credit, spend, returning) }),
        ...(checkDebit && id === 'C' && { accounting: {
          txid: returning.txid, sends: 1, debitSats: returning.amountSats,
          feeSats: returning.feeSats, changeSats: returning.changeSats,
          confirmations: pending ? 0 : 1, blockHash: pending ? null : tips.get(height),
        } }),
        ...(event === 'restore' && { originalUnloaded: true, backupUnchanged: true, restoredIntoNewWallet: true }),
      });
    }
  }

  function crash(id, event, extra = {}) {
    const signal = events[position++];
    assert.ok(Number.isSafeInteger(signal?.sequence) && signal.sequence > 0);
    assert.deepEqual(signal, {
      id, event, ...(vm && { boot: boots[id] }), signal: 'SIGKILL',
      noDump: true, cookieCleared: true, lastTip: tips.get(104), utxoHash: ledgers.get(104),
      txid: returning.txid, signedDigest: returning.signedDigest, sequence: signal.sequence, ...extra,
    });
  }

  function cold(id, event) {
    const sequence = events[position]?.sequence;
    assert.ok(Number.isSafeInteger(sequence) && sequence > 0 && Number.isSafeInteger(sequence + 1));
    if (revision !== resumeArchive) assert.equal(sequence, 1);
    take(id, event, 104, 0, {
      utxoHash: ledgers.get(104), verified: true, sequence, noDump: true, inputUnspent: true,
      outputsAbsent: true, ...(id === 'C' && { forwarded: 0 }),
    });
    return sequence;
  }

  function recoverOnce(mineOffline, priorSequence) {
    const again = priorSequence !== undefined;
    if (again) {
      crash('C', 'crash-again', { sequence: priorSequence, forwarded: 0, networkactive: false, connections: 0 });
    } else {
      crash('C', 'crash');
    }
    take('B', again ? 'still-down' : 'sender-down', 104, 1);
    if (mineOffline) {
      take('B', 'remine', 105, 0);
      take('A', 'mined-away', 105, 0);
    }

    const sequence = cold('C', again ? 'cold-again' : 'cold');
    const recovered = again ? 'recovered-again' : 'recovered';
    audit('C', recovered, 104, 1, returning, { sequence: sequence + 1, forwarded: 0 });
    return sequence + 1;
  }

  function relayTraffic(id, delivered) {
    return {
      txReceivedBytes: delivered && id === 'B' ? wireBytes : 0,
      txSentBytes: delivered && id === 'C' ? wireBytes : 0,
    };
  }

  function restartMiner() {
    take('A', 'isolate-payer', 104, 1);
    crash('B', 'miner-crash', { connections: 0, networkactive: false });
    cold('B', 'miner-cold');
  }

  function minerReceipt(event, delivered, extra = {}) {
    assert.equal(typeof delivered, 'boolean');
    take('B', event, 104, Number(delivered), {
      sequence: delivered ? 2 : 1, ...relayTraffic('B', delivered),
      txid: delivered ? returning.txid : null, signedDigest: delivered ? returning.signedDigest : null,
      ...extra,
    });
  }

  function checkRetry(identity) {
    const request = { explicitRetry: true, previewOnly: true, ...identity };
    if (!lostReply) {
      take('C', 'retry-return', 104, 1, request);
      return;
    }

    // In the delayed case only the preview has run. A native call and its
    // withheld reply must both wait for the replacement observation.
    const unknown = { delivery: 'unknown', sendCalls: 1 };
    if (deferred) {
      take('C', 'defer-return', 104, 1, {
        ...request, dispatchDeferred: true, outboundPaused: true, delivery: 'unknown', sendCalls: 0,
      });
    } else {
      take('C', 'retry-without-reply', 104, 1, {
        ...request, ...unknown, replyWithheld: true, outboundPaused: true,
      });
    }
    minerReceipt('receipt-pending', false, { samePeer: true, delivery: 'unknown' });
    if (!drop) take('C', 'resume-return', 104, 1, { ...identity, ...unknown, outboundPaused: false });
  }

  // The observation windows run in sequence. Their combined elapsed
  // time must fit inside this trial even when both look valid in isolation.
  function observe(event, automatic, extra = {}) {
    const elapsedMs = events[position]?.elapsedMs;
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 15_000 && elapsedMs <= remainingMs);
    remainingMs -= elapsedMs;
    minerReceipt(event, automatic, { automatic, elapsedMs, windowMs: 15_000, ...extra });
  }

  function checkAnnouncement(identity) {
    const automatic = events[position]?.automatic;
    observe('observe-relay', automatic);
    if (automatic) return 'none';

    if (revision !== relayArchive) {
      if (controlled) {
        take('C', 'release-return', 104, 1, { controlledRelease: true, previewOnly: true, ...identity });
      }
      const suppressed = events[position]?.retrySuppressed;
      minerReceipt(controlled ? 'recheck-late' : 'recheck-relay', suppressed,
        { samePeer: true, retrySuppressed: suppressed });
      if (controlled) {
        assert.equal(suppressed, true, 'The controlled return must reach B before the retry decision');
        return 'release';
      }
      if (suppressed) return 'none';
    }
    checkRetry(identity);
    return 'retry';
  }

  function checkReconnect(identity) {
    // A replacement peer starts with empty counters. Its pool must already
    // contain the original payment with no intervening insertion or removal.
    const uncertain = { delivery: 'unknown', sendCalls: 1 };
    take('C', 'return-disconnected', 104, 1, uncertain);
    take('B', 'miner-unlinked', 104, 1, { delivery: 'unknown' });
    const retained = { ...identity, sequence: 2, peerChanged: true, txReceivedBytes: 0, txSentBytes: 0 };
    take('C', 'return-reconnected', 104, 1, { ...retained, ...uncertain });
    take('B', 'receipt-recovered', 104, 1, { ...retained, delivery: 'received' });
  }

  function checkDrop(identity) {
    const unknown = { delivery: 'unknown' };
    const waiting = { ...unknown, sendCalls: deferred ? 0 : 1, ...relayTraffic('C', false) };
    take('C', 'drop-return', 104, 1, { ...waiting, outboundPaused: false, discarded: true });
    take('B', 'miner-unlinked', 104, 0, unknown);
    const retained = { ...waiting, ...identity, sequence: 2 };
    take('C', 'return-reconnected', 104, 1, { ...retained, peerChanged: true });
    observe('observe-replacement', false, { ...unknown, peerChanged: true });
    const retry = { ...identity, sendCalls: deferred ? 1 : 2, samePeer: true };
    const request = { ...retry, ...unknown, explicitRetry: true, previewOnly: true };
    const received = { samePeer: true, delivery: 'received' };
    if (drop === 'defer') {
      take('C', 'release-deferred', 104, 1, { ...request, replyWithheld: true });
      minerReceipt('recheck-arrival', true, { ...received, retrySuppressed: true });
    } else {
      minerReceipt('recheck-replacement', false, { ...unknown, samePeer: true, retrySuppressed: false });
      // Without explicit reannouncement, leave A offline and the return unconfirmed.
      if (held) {
        take('C', 'hold-return', 104, 1, { ...retained, samePeer: true });
        return;
      }
      if (drop === 'race') {
        // Only the sender has observed the transfer. A must remain
        // isolated until B independently identifies the signed payment.
        take('C', 'release-racing', 104, 1, { ...request, replyWithheld: true });
        take('C', 'guard-return', 104, 1, {
          ...request, retrySuppressed: true, sequence: 2, ...relayTraffic('C', true),
        });
      } else {
        take('C', 'reannounce-return', 104, 1, request);
      }
    }
    minerReceipt('relay-received', true, received);
    take('C', 'relay-sent', 104, 1, {
      ...retry, sequence: 2, ...relayTraffic('C', true), announcement: 'retry', replyWithheld: true,
    });
    take('A', 'restore-payer', 104, 1);
  }

  function checkRelay() {
    // A wallet call alone cannot prove delivery. Both endpoints must agree
    // on the bytes transferred over the sole link while A is still offline.
    const { txid, signedDigest } = returning;
    const announcement = checkAnnouncement({ txid, signedDigest });
    if (lostReply) assert.equal(announcement, 'retry', 'Expected a retry with its reply withheld');
    if (drop) return checkDrop({ txid, signedDigest });
    if (reconnect) {
      // Bytes on the first socket alone cannot prove payment identity.
      take('B', 'receipt-interrupted', 104, 1, { ...relayTraffic('B', true), samePeer: true, delivery: 'unknown' });
    } else {
      minerReceipt('relay-received', true);
    }
    take('C', 'relay-sent', 104, 1, {
      sequence: 2, ...relayTraffic('C', true), txid, signedDigest,
      ...(revision !== relayArchive && { announcement, sendCalls: Number(announcement !== 'none') }),
      ...(lostReply && { replyWithheld: true }),
    });
    if (reconnect) checkReconnect({ txid, signedDigest });
    take('A', 'restore-payer', 104, 1);
  }

  function restart() {
    const confirmed = recovery === 'confirmed';
    // Mining during the outage is permitted only on the final interruption.
    const restored = recoverOnce(confirmed && !twice);
    if (twice) recoverOnce(confirmed, restored);
    if (relay) restartMiner();

    const { forwarded, blockBytes } = events[position] ?? {};
    assert.ok(Number.isSafeInteger(forwarded) && forwarded > 0);
    assert.ok(Number.isSafeInteger(blockBytes) && (confirmed ? blockBytes > 0 : blockBytes === 0));
    const height = confirmed ? 105 : 104;
    take('C', 'rejoin ' + height, height, confirmed ? 0 : 1, { blockBytes, forwarded });
    if (relay) checkRelay();
    if (!confirmed && !held) take('B', 'remine', 105, 0);
  }

  for (const id of 'BAC') {
    assert.ok(events[position], 'Missing startup event');
    const { boot, endpoint, kernel, node } = events[position];
    assert.match(node, /^v24\.\d+\.\d+$/);
    assert.match(kernel, /^\d+\.\d+\.[a-zA-Z0-9._+-]+$/);
    if (vm) {
      assert.match(boot, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      boots[id] = boot;
    } else {
      assert.ok(Number.isInteger(endpoint) && endpoint > 0 && endpoint <= 65535 && !ports.has(endpoint));
      ports.add(endpoint);
    }
    take(id, 'ready', 0, 0, {
      kernel, node, core: 320100,
      ...(vm ? { ip: hosts[id], peers: Object.values(hosts).filter(ip => ip !== hosts[id]), offline: false }
        : { endpoint }),
      ...(id === 'A' && { returnAddress: returning.address }),
      ...(id === 'C' && { recipient: credit.address, backupCreated: true }),
    });
  }
  take('A', 'fund', 101, 0);
  for (const id of 'ABC') take(id, 'connected', 101, 0);
  take('A', 'pay ' + credit.address, 101, 1, { txid: credit.txid });
  audit('CBA', 'credit-pending', 101, 1);
  take('B', 'mine-credit', 102, 0);
  audit('ABC', 'credited', 102, 0);
  audit('C', 'restore', 102, 0);
  take('C', 'spend ' + returning.address, 102, 1, { txid: returning.txid });
  audit('ABC', 'spend-pending', 102, 1, returning);
  if (fork) {
    take(fork, 'disconnect', 102, 1);
    take('B', 'one-peer', 102, 1);
    take('B', 'mine-spend', 103, 0);
    audit('B' + online, 'first-confirmed', 103, 0, returning);

    // The competing peer alone supplies these two anchors. Its history
    // and the two reorganized peers must then agree at both later tips.
    replacement = events[position]?.branch?.block103;
    assert.match(replacement, hash);
    tips.set(104, events[position].tip);
    take(fork, 'compete', 104, 1, { branch: branch(fork, 104) });
    take(fork, 'reconnect', 104, 1);
    audit('ABC', 'rolled-back', 104, 1, returning);
    if (recovery) restart();
    else take('B', 'remine', 105, 0);
    if (!held) audit('ABC', 'reconfirmed', 105, 0, returning);
  } else {
    take('B', 'mine-spend', 103, 0);
    audit('ABC', 'settled', 103, 0, returning);
  }
  const finalHeight = held ? 104 : fork ? 105 : 103;
  for (const id of 'CAB') {
    const pending = held && id !== 'B' ? 1 : 0;
    take(id, 'halt', finalHeight, pending, { daemonStopped: true });
  }
  assert.equal(position, events.length);

  const ids = [
    credit.inputTxid,
    ...[credit, returning].flatMap(tx => [tx.txid, tx.signedDigest, tx.address, tx.changeAddress]),
    ...[...tips.values()].slice(1), ...(fork ? [replacement] : []),
    ...ledgers.values(), ...Object.values(boots),
  ];
  assert.equal(new Set([genesis, ...ids]).size, ids.length + 1, 'Duplicate spend identity');
  return ids;
}

export function verifySpendTrials(read, suffix = '') {
  const ids = verifyDisconnectedRuns(read);
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    ids.push(...verifyReceiverView(read('receiver-' + mode + suffix), vm));
    ids.push(...replay(read('spend-' + mode + suffix), vm, null, archived));
  }
  assert.equal(new Set(ids).size, ids.length, 'Expected independent spend and receiver trials');
  return ids;
}

export function verifyArchive() {
  const current = verifySpendTrials(name => JSON.parse(file('evidence/v0.11-dev.23/' + name + '.json')));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.22');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified restored spending, both wallet inventories, mined receipts and disconnected controls.');
}
