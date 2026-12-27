// Offline replay of the observed native branch switch. No daemon is started.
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
  'lab/cluster.py', 'lab/accept.py', 'lab/partition.py', 'lab/receive.py', 'lab/payer-reorg.py',
  'lab/partition-guest.mjs', 'lab/payer-reorg-guest.mjs', 'link.mjs', 'core/p2p-node.mjs',
  'core/qbit-p2p-32.1.patch', 'core/reannounce.mjs', 'core/wire-links.mjs',
];
const vmSources = ['lab/mesh.py', 'lab/native-init.sh', 'lab/archive.py', 'lab/create-mesh.mjs'];
const indexSources = ['lab/payer-index.mjs', 'native/index.mjs', 'native/receipt.mjs'];
const recoverySources = ['lab/interrupt-recovery.mjs', 'lab/reorg-recovery.mjs', 'lab/payer-resume.mjs'];
const exitSources = ['lab/payer_exit.py', 'lab/payer-exit-guest.mjs'];
const rebootSources = ['lab/payer_exit.py', 'lab/payer_reboot.py', 'lab/payer-reboot-guest.mjs'];
const viewSources = [
  'lab/payer-view.mjs', 'wallet/server.mjs', 'wallet/rpc.mjs', 'wallet/snapshot.mjs',
  'wallet/requests.mjs', 'wallet/reservations.mjs', 'wallet/receive.mjs', 'native/rpc.mjs',
  'shared/rpc-transport.mjs', 'shared/viewer-http.mjs', 'shared/viewer-options.mjs',
  'wallet/public/app.js', 'wallet/public/index.html', 'wallet/public/style.css', 'wallet/public/favicon.svg',
];
const exitDiagnostic = 'A resume-pending guest-exit';

// Historical reports bind changed sources to one immutable revision.
// Fresh trials always use the controller and guest in this checkout.
const lateSources = new Map([
  ['lab/payer-reorg.py', '136e53a4021caac3650004cf02a38c3820fa19a1dda65b31049c6a924a995dc7'],
  ['lab/payer-reorg-guest.mjs', 'c0acdd2eafa241af47382de559dc79e251d5d623c91ebb837618fcc79353c55b'],
]);
const pendingSources = new Map([
  ['lab/payer-reorg.py', '33a3cdec3abb636d3dce7c011ba6c94c5cf6b190a09b168cb878fd715601e984'],
  ['lab/payer-reorg-guest.mjs', 'f37dfaf2ef6df0f41723c5b52efedd7585a95af52a9ac6a690b67279624e000f'],
]);
const repeatSources = new Map([
  ['lab/payer-reorg.py', '46eb60f44122203cf33a9e497c349c7ac0c247daf379edacdd8867bf04d02354'],
  ['lab/payer-reorg-guest.mjs', '0a1a85accd3a646e74c6d658a46257c5656b915f4d1a365ee35fef71a23d5424'],
]);
const delayedSources = new Map([
  ['lab/payer-reorg.py', '880673eed6817d1588f677c8d7582b925fae24104285eb3a05191ca9e5baf0df'],
  ['lab/payer-reorg-guest.mjs', 'f0cae114fd003ddf294c979cd47a0155551780afe6079641ad186f3e4429b165'],
]);
const indexedSources = new Map([
  ['lab/payer-reorg.py', 'be0f38d52be3a99317644da02d2ec382b4a15049c937318cb5ac5cac3bef5419'],
  ['lab/payer-reorg-guest.mjs', '90979a23ca6fe8f48e7d4eae29c922281d02c33845e361aa0403f0f7f44bff12'],
]);
const tracedSources = new Map([
  ['lab/payer-reorg.py', '2b473b9ae8adc7d63c56e87f27e98ff197a0fe07d838d082a2237373d6a63ed8'],
  ['lab/payer-reorg-guest.mjs', '1156f850894feeb45fb91fac8c40067ee9636494354406fbba71ca966e984c9f'],
]);
const exitRevision = new Map([
  ['lab/payer-reorg.py', 'ff2a03e58222bcfd41c264f68115bce1c97976028271f09eb192819651fa54a3'],
  ['lab/payer-reorg-guest.mjs', '0cc38e1a3810fa4b2e187e93d0fb43699cf7c6396399089a5d8b2d0452210fab'],
]);
const rebootRevision = new Map([
  ['lab/payer-reorg.py', 'f67e6b99a8c973d1f66cd3e202e238da2c273418a9c28df56d3fcd6e1a48c30d'],
  ['lab/payer-reorg-guest.mjs', '7b631dca3237d040ee3eacefa83cbcb0d5f296cdf3dcc7051c886a8aaebdfe38'],
  ['lab/payer_reboot.py', '0510174c4a31d11fad08c343d4f0bf83efe1adb0711da728bbbc61e215b81679'],
]);
const coldRevision = new Map([
  ['lab/payer-reorg.py', '7938a4d0233f037bddfbf5be53556a5cac43b2d7e974df37f5f59895deba5ac2'],
  ['lab/payer-reorg-guest.mjs', '3fa2e409fd8e03e2c4b582b973b8c93c54b55800832c87452f1ac8987d190355'],
]);

// Keep the expected order independent of the guest's implementation.
const resumeStages = [
  'preflight', 'startup', 'download', 'connection', 'pool', 'branch', 'wallet-load', 'accounting', 'status', 'index',
];
const stages = new Map([
  ['resume', resumeStages],
  ['resume-pending', resumeStages],
  ['resume-twice', resumeStages],
  ['cold-start', ['preflight', 'startup', 'isolation', 'pool', 'inputs', 'ledger', 'status', 'index']],
  ['restore-pool', ['isolation', 'pool', 'wallet-load', 'accounting', 'status', 'index']],
  ['catch-up', ['isolation', 'connection', 'download', 'accounting', 'pool', 'status', 'index']],
  ['rejoin', ['connection', 'accounting', 'pool', 'ledger', 'status', 'index']],
]);

const amount = 700_000_000;
const fee = 2_910;
const change = 5_000_000_000 - amount - fee;
const hex = /^[0-9a-f]{64}$/;

function positive(value) {
  assert.ok(Number.isSafeInteger(value) && value > 0);
  return value;
}

function checkReport(report, vm, { pinned, indexed, traced, viewer }, { exitOnly, reboot }) {
  const { started_utc, completed_utc, events } = report;
  assert.equal(typeof vm, 'boolean');
  assert.ok(Array.isArray(events));
  for (const time of [started_utc, completed_utc]) {
    assert.match(time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{6})?\+00:00$/);
    assert.equal(new Date(time).toISOString().slice(0, 19), time.slice(0, 19));
  }
  assert.ok(Date.parse(started_utc) < Date.parse(completed_utc));
  const paths = [...sources];
  if (vm) paths.push(...vmSources);
  if (indexed) paths.push(...indexSources);
  if (traced) paths.push(...recoverySources);
  if (viewer) paths.push(...viewSources);
  if (exitOnly) paths.push(...exitSources);
  if (reboot) paths.push(...rebootSources);
  const digest = path => pinned?.get(path) ?? hash(path);
  assert.deepEqual(report, {
    result: 'pass', started_utc, completed_utc, events, daemon_sha256: daemon,
    ...((exitOnly || reboot) && { expected_failure: exitDiagnostic }),
    ...(reboot && { sameStorage: true, freshProcess: true }),
    source_sha256: Object.fromEntries(paths.map(path => [path, digest(path)])),
    ...(vm ? {
      topology: 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet',
      all_guests_powered_off: true,
    } : { topology: 'Three local processes, native loopback P2P', clean_shutdown: true }),
  });
}

// Exact peer sets are required throughout payment, partition and recovery.
// Negotiation at startup and connection closure during shutdown can race.
function network(row, id, links, vm) {
  const allowed = id === 'B' ? ['A', 'C'] : ['B'];
  const { connections, channels } = row;
  assert.ok(Number.isInteger(connections) && connections >= 0 && connections <= allowed.length);
  const result = { connections: links?.length ?? connections, networkactive: links !== '' };
  if (vm) {
    assert.ok(Array.isArray(channels) && new Set(channels).size === channels.length);
    assert.ok(channels.every(ip => allowed.some(peer => ip === hosts[peer])));
    if (links !== undefined) assert.deepEqual(channels.toSorted(), [...links].map(peer => hosts[peer]).sort());
    result.channels = channels;
  }
  return result;
}

function payer(confirmed) {
  return { locked: true, reserve: 14, pendingSats: confirmed ? 0 : change, spendableSats: confirmed ? change : 0 };
}

function receiver(confirmed) {
  return {
    locked: true, confirmations: Number(confirmed),
    spendableSats: confirmed ? amount : 0, pendingSats: confirmed ? 0 : amount,
  };
}

function indexedAccount(address, sats, confirmed) {
  const balanceSats = confirmed ? sats : 0;
  return { address, balanceSats, spendableSats: balanceSats, receivedSats: balanceSats,
    pendingSats: sats - balanceSats, immatureSats: 0, sentSats: 0, txCount: 1 };
}

// Reconstruct the explorer's public view from the independently checked
// payer and peer events. The previous active height determines cache reuse.
function expectedIndex(row, recipient, changeAddress, lastHeight, replacement) {
  const { event, height, tip, pending, connections: peers, txid } = row;
  const absent = event === 'cold-start';
  const confirmed = !absent && !pending;
  const common = lastHeight === 102 ? 101 : lastHeight;
  const info = {
    height, tip, pending, peers, stale: false, readBlocks: height - common,
    txCount: height + 1 + Number(!absent), blockTransactions: 1 + Number(confirmed),
    ...(height > 102 && { replacement }),
  };
  if (absent) return { ...info, txid: null, recipient: null, change: null };
  return {
    ...info, txid, feeSats: fee, blockHash: confirmed ? tip : null, confirmations: Number(confirmed),
    recipient: indexedAccount(recipient, amount, confirmed),
    change: indexedAccount(changeAddress, change, confirmed),
  };
}

function expectedView(index, previous, events) {
  const { height, tip, peers, change, recipient, confirmations, txid } = index;
  // C never joined the original branch at 102. Once A rejoins, its public
  // recipient output must match a locked C wallet on the same block.
  if (height > 102) {
    const credit = events.find(row => row.id === 'C' && row.event === 'audit ' + height &&
      row.tip === tip && row.txid === txid);
    assert.deepEqual(credit?.wallet, {
      locked: true, confirmations, pendingSats: recipient.pendingSats, spendableSats: recipient.spendableSats,
    });
  }
  return {
    height, tip, peers, walletLocked: true, stale: false,
    spendableSats: change.spendableSats, pendingSats: change.pendingSats,
    lockedSats: 0, immatureSats: 0, receipts: [],
    fallbackHeight: previous?.height ?? null, fallbackTip: previous?.tip ?? null,
  };
}

function replay(report, vm, scenario, profile) {
  const exitOnly = scenario === 'exit';
  const cold = scenario === 'cold';
  const reboot = scenario === 'reboot' || cold;
  const mineOffline = scenario === 'delayed';
  const repeatCrash = mineOffline || scenario === 'repeat';
  const pendingReturn = cold || repeatCrash || scenario === 'pending';
  checkReport(report, vm, profile, { exitOnly, reboot });
  const { indexed, traced } = profile;
  const { events } = report;
  const boots = {};
  const bootHistory = [];
  const tips = new Map([[0, genesis]]);
  const identity = id => vm ? { id, boot: boots[id] } : { id };
  let index = 0;
  let changeAddress, active102, lastView;
  let indexedHeight = -1;

  function take(id, event, height, pending, links, fields = {}) {
    const row = events[index++];
    assert.ok(row, 'Missing ' + id + ' ' + event);
    if (!tips.has(height)) tips.set(height, row.tip);
    const expected = {
      ...identity(id), event, height, pending, tip: tips.get(height),
      chainwork: (2 * (height + 1)).toString(16).padStart(64, '0'),
      ...network(row, id, links, vm), ...fields,
    };
    if (traced && id === 'A' && stages.has(event)) expected.recovery = stages.get(event);
    if (indexed && id === 'A' && (event === 'pending' || indexedHeight >= 0) && event !== 'halt') {
      if (event === 'pending') {
        changeAddress = row.index.change.address;
        assert.match(changeAddress, /^qbcrt1z[ac-hj-np-z02-9]{58}$/);
      }
      active102 ??= fields.replacedBy;
      // A newly booted guest must rebuild its index from genesis.
      const priorHeight = event === 'ready' ? -1 : indexedHeight;
      expected.index = expectedIndex(expected, recipient, changeAddress, priorHeight, active102);
      if (profile.viewer && reboot && (event === 'ready' || lastView)) {
        expected.view = expectedView(expected.index, lastView, events);
        lastView = expected.view;
      }
      indexedHeight = height;
    }
    assert.deepEqual(row, expected);
  }

  const [, firstPayer, { recipient }] = events;
  assert.match(recipient, /^qbcrt1z[ac-hj-np-z02-9]{58}$/);
  const endpoints = new Set();
  function runtime(id, restored = false) {
    const { node, kernel, boot, endpoint } = events[index];
    assert.match(node, /^v24\.\d+\.\d+$/);
    assert.match(kernel, /^\d+\.\d+\.[a-zA-Z0-9._+-]+$/);
    if (restored) {
      assert.equal(node, firstPayer.node);
      assert.equal(kernel, firstPayer.kernel);
    }
    if (vm) {
      assert.match(boot, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      boots[id] = boot;
      bootHistory.push(boot);
    } else {
      assert.ok(positive(endpoint) <= 65535 && !endpoints.has(endpoint));
      endpoints.add(endpoint);
    }
    return {
      node, kernel, core: 320100, ...(id === 'C' && { recipient }),
      ...(vm ? { ip: hosts[id], peers: Object.values(hosts).filter(ip => ip !== hosts[id]), offline: restored }
        : { endpoint }),
    };
  }
  for (const id of 'BAC') take(id, 'ready', 0, 0, undefined, runtime(id));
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

  const mined = { txid, verified: true, oldInputOnChain: false, creditedOnChain: true };
  take('C', 'disconnect', 101, 1, '');
  take('B', 'one-peer', 101, 1, 'A');
  take('B', 'confirm', 102, 0, 'A');
  const first = events[index].utxoHash;
  take('B', 'audit 102', 102, 0, 'A', { ...mined, utxoHash: first });
  const previousTip = tips.get(102);
  take('A', 'audit 102', 102, 0, 'B', {
    ...outgoing, txSentBytes: bytes, verified: true, utxoHash: first, walletBlock: previousTip, balance: payer(true),
  });
  const interruption = { signal: 'SIGKILL', noDump: true, ...(traced && { cookieCleared: true }) };
  assert.deepEqual(events[index++], {
    ...identity('A'), event: 'crash', lastTip: previousTip, utxoHash: first, ...interruption,
  });

  // The replacement branch excludes the payment at both 102 and 103.
  // B must undo the first debit and recover the same signed bytes in its pool.
  const pending = { ...signed, txReceivedBytes: 0, txSentBytes: 0 };
  take('C', 'compete', 103, 1, '', { ...pending, wallet: receiver(false) });
  take('C', 'reconnect', 103, 1, 'B');
  const rollback = events[index].utxoHash;
  const undone = { ...pending, verified: true, utxoHash: rollback, oldInputOnChain: true, creditedOnChain: false };
  function auditRollback(links) {
    take('B', 'audit 103', 103, 1, links, undone);
    take('C', 'audit 103', 103, 1, 'B', { ...undone, wallet: receiver(false) });
  }
  auditRollback('C');

  // The first worker must reach the barrier before EOF. Only a fresh
  // worker may rejoin the surviving peers after this checkpoint.
  if (exitOnly || reboot) {
    const request = { ...identity('A'), command: 'resume-pending' };
    assert.deepEqual(events[index++], {
      ...request, event: 'exit-barrier', noDump: true, cookieCleared: true,
    });
    assert.deepEqual(events[index++], {
      ...request, event: 'guest-exit', diagnostic: exitDiagnostic, status: 0,
      ...(vm && { poweredDown: true, initError: false }),
    });
  }

  function readDisk() {
    // The old confirmation and locked balance must be visible from disk
    // before A has a peer that can supply the replacement chain.
    take('A', 'ready', 102, 0, '', {
      ...runtime('A', true), ...signed, input, verified: true, utxoHash: first, walletBlock: previousTip,
      balance: payer(true), noDump: true, walletsBeforeLoad: 0,
    });
  }

  function recovery() {
    const { replacedBy, blockBytes } = events[index];
    return {
      blockBytes: positive(blockBytes), previousTip, replacedBy, oldDepth: -1,
      ...(!reboot && { loadedAfterSync: true }),
    };
  }

  const onReturn = { ...outgoing, txSentBytes: 0, verified: true };
  const miningPeers = pendingReturn && !mineOffline ? 'AC' : 'C';
  let replacement, offline, pendingSequence;
  if (cold) {
    readDisk();
    replacement = recovery();
    // Both sequence transitions belong to the new process. One entry is
    // restored on rollback and removed on the next block.
    const sequenceBefore = positive(events[index].sequenceBefore);
    pendingSequence = positive(sequenceBefore + 1);
    take('A', 'resync-pending', 103, 1, 'B', {
      ...onReturn, ...replacement, utxoHash: rollback, balance: payer(false),
      commonAncestor: tips.get(101), sequenceBefore, sequence: pendingSequence, walletConfirmations: 0,
    });
    auditRollback('AC');
  } else if (pendingReturn) {
    replacement = recovery();
    const sequence = positive(events[index].sequenceBeforeLoad);
    take('A', repeatCrash ? 'resume-twice' : 'resume-pending', 103, 1, 'B', {
      ...onReturn, ...replacement, utxoHash: rollback, balance: payer(false),
      poolBeforeLoad: true, walletConfirmations: 0, sequenceBeforeLoad: sequence, sequenceAfterLoad: sequence,
    });
    auditRollback('AC');

    if (repeatCrash) {
      const ledger = { verified: true, utxoHash: rollback };
      const restored = { ...ledger, ...signed, input, balance: payer(false) };
      assert.deepEqual(events[index++], {
        ...identity('A'), event: 'crash-pending', ...restored, ...onReturn,
        lastTip: tips.get(103), sequence, ...interruption,
      });
      take('B', 'one-peer', 103, 1, 'C');
      // A new daemon has a new sequence counter. Only compare snapshots
      // within that process, across the offline wallet load and rejoin.
      const empty = positive(events[index].sequence);
      const inserted = positive(empty + 1);
      take('A', 'cold-start', 103, 0, '', {
        ...ledger, sequence: empty, noDump: true, wallets: 0, inputUnspent: true,
      });
      offline = { ...restored, sequence: inserted };
      take('A', 'restore-pool', 103, 1, '', offline);
      auditRollback('C');
      if (!mineOffline) {
        take('A', 'rejoin', 103, 1, 'B', { ...offline, ...onReturn });
        auditRollback('AC');
      }
    }
  }

  take('B', 'confirm', 104, 0, miningPeers);
  const last = events[index].utxoHash;
  function auditFinal(links) {
    take('B', 'audit 104', 104, 0, links, { ...mined, utxoHash: last });
    take('C', 'audit 104', 104, 0, 'B', { ...mined, utxoHash: last, wallet: receiver(true) });
  }
  auditFinal(miningPeers);
  const settled = { ...onReturn, utxoHash: last, walletBlock: tips.get(104), balance: payer(true) };
  if (pendingReturn) {
    if (mineOffline) {
      // Require both observations in order. A still has the exact pending
      // view after C records its credit, then one removal on the new block.
      take('A', 'still-pending', 103, 1, '', offline);
      take('A', 'catch-up', 104, 0, 'B', {
        ...settled, sequence: positive(offline.sequence + 1), blockBytes: positive(events[index].blockBytes),
      });
    }
    take('A', 'audit 104', 104, 0, 'B', {
      ...settled, ...(cold && { parent: tips.get(103), sequence: positive(pendingSequence + 1) }),
    });
    if (mineOffline) auditFinal('AC');
  } else if (reboot) {
    readDisk();
    replacement = recovery();
    take('A', 'resync', 104, 0, 'B', {
      ...settled, ...replacement, commonAncestor: tips.get(101), parent: tips.get(103),
    });
    auditFinal('AC');
  } else if (!exitOnly) {
    replacement = recovery();
    take('A', 'resume', 104, 0, 'B', { ...settled, ...replacement });
    auditFinal('AC');
  }
  for (const id of exitOnly ? 'CB' : 'CAB') {
    take(id, 'halt', 104, 0, undefined, { daemonStopped: true });
    if (exitOnly && id === 'B') {
      const halt = events[index - 1];
      assert.ok(halt.connections <= 1);
      if (vm) assert.ok(!halt.channels.includes(hosts.A));
    }
  }
  assert.equal(index, events.length);

  const ids = [txid, input, signedDigest, first, rollback, last];
  if (!exitOnly) ids.push(replacement.replacedBy);
  ids.push(...tips.values());
  for (const value of ids) assert.match(value, hex);
  ids.push(recipient, ...bootHistory);
  if (indexed) ids.push(changeAddress);
  assert.equal(new Set(ids).size, ids.length);
  return ids.filter(value => value !== genesis);
}

export function verifyPayerReorg(report, vm) {
  return replay(report, vm, 'late', { pinned: lateSources });
}

export function verifyReconfirmedReorg(report, vm) {
  return replay(report, vm, 'late', { pinned: pendingSources });
}

export function verifyPendingReorg(report, vm) {
  return replay(report, vm, 'pending', { pinned: pendingSources });
}

export function verifyRepeatReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat'].includes(scenario));
  return replay(report, vm, scenario, { pinned: repeatSources });
}

export function verifyDelayedReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed'].includes(scenario));
  return replay(report, vm, scenario, { pinned: delayedSources });
}

export function verifyIndexedReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed'].includes(scenario));
  return replay(report, vm, scenario, { pinned: indexedSources, indexed: true });
}

export function verifyTracedReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed'].includes(scenario));
  return replay(report, vm, scenario, { pinned: tracedSources, indexed: true, traced: true });
}

export function verifyExitReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed', 'exit'].includes(scenario));
  return replay(report, vm, scenario, { pinned: exitRevision, indexed: true, traced: true });
}

export function verifyRebootReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed', 'exit', 'reboot'].includes(scenario));
  return replay(report, vm, scenario, { pinned: rebootRevision, indexed: true, traced: true });
}

export function verifyColdReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed', 'exit', 'reboot', 'cold'].includes(scenario));
  return replay(report, vm, scenario, { pinned: coldRevision, indexed: true, traced: true });
}

export function verifyCurrentReorg(report, vm, scenario) {
  assert.ok(['late', 'pending', 'repeat', 'delayed', 'exit', 'reboot', 'cold'].includes(scenario));
  return replay(report, vm, scenario, { indexed: true, traced: true, viewer: true });
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(hash('bin/qbitd-p2p'), daemon);
  const ids = ['proc', 'vm'].flatMap(mode =>
    verifyPayerReorg(read('evidence/v0.11-dev.10/reorg-' + mode + '.json'), mode === 'vm'));
  assert.equal(ids.length, new Set(ids).size);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified payer recovery across a higher-work branch and one reconfirmed payment.');
}
