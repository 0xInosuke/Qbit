// After the receipt was revoked, B lost its volatile pool. C must be
// the only peer when the original signed transaction reaches B again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkSource } from './verify-return-displaced.mjs';
import {
  archivedRevokedIds, verifyRevoked, verifyRevokedPrefixes, verifyRevokedTrials,
} from './verify-return-revoked.mjs';
import { checkSpendingGuest } from './verify-spend.mjs';

const wireBytes = 5_428;

function checkRecovery(events, pending, payment) {
  const [payer, miner, sender] = events.slice(79, 82);
  const { txid, signedDigest, feeSats, amountSats, vsize } = payment;
  const identity = { txid, signedDigest };
  const { utxoHash } = miner;
  const vm = miner.boot !== undefined;
  const machine = row => ({ id: row.id, ...(vm && { boot: row.boot }) });
  const channels = (...peers) => vm ? { channels: peers } : {};
  const detached = { connections: 0, ...channels() };
  function wallet(row, connected) {
    return {
      ...machine(row), ...pending, event: connected ? 'reconnect' : 'disconnect',
      networkactive: connected, walletLocked: true,
      ...(connected ? { connections: 1, ...channels('10.17.17.2') } : detached),
    };
  }
  const cold = { ...machine(miner), ...pending, pending: 0, networkactive: true, walletCount: 0 };
  const linked = { ...cold, connections: 1, ...channels('10.17.17.3') };
  // Core starts at 1. B saw the credit enter and leave, the return
  // arrive, then four pairs of removal and re-entry on reorganization.
  const sequence = 1 + 2 + 1 + 4 * 2;
  assert.deepEqual(events.slice(84, 90), [
    wallet(payer, false),
    wallet(sender, false),
    {
      ...machine(miner), ...identity, event: 'pool-crash', signal: 'SIGKILL', sequence, utxoHash,
      noDump: true, cookieCleared: true, lastTip: pending.tip, networkactive: false, connections: 0,
    },
    {
      ...cold, ...detached, event: 'pool-cold', utxoHash, verified: true, sequence: 1,
      noDump: true, inputUnspent: true, outputsAbsent: true,
    },
    wallet(sender, true),
    {
      ...linked, event: 'pool-empty', sequence: 1, txid: null, signedDigest: null,
      txReceivedBytes: 0, txSentBytes: 0,
    },
  ]);

  // A sender's wire counters alone cannot establish receipt. Check B's
  // independent pool read before allowing A to reconnect.
  const source = { ...wallet(sender, true), ...identity };
  assert.deepEqual(events.slice(90, 94), [
    {
      ...source, event: 'pool-announce', amountSats, feeSats, vsize,
      peers: 1, previewOnly: true, announced: true, sendCalls: 1,
    },
    {
      ...linked, ...identity, event: 'pool-received', pending: 1, sequence: 2,
      txReceivedBytes: wireBytes, txSentBytes: 0, samePeer: true,
    },
    {
      ...source, event: 'pool-sent', txReceivedBytes: 0, txSentBytes: wireBytes,
      samePeer: true, delivery: 'unknown',
    },
    wallet(payer, true),
  ]);
  assert.deepEqual(events.slice(94, 97), events.slice(79, 82));
}

function project(trial) {
  const events = trial?.events;
  assert.ok(Array.isArray(events) && events.length === 104 && events.every(row => row && typeof row === 'object'));
  checkSpendingGuest(trial.source_sha256, 30);
  const controller = structuredClone(trial.controller);
  checkSource(controller?.source_sha256, 'lab/pool_trial.py');
  delete controller.source_sha256['lab/pool_trial.py'];
  const { spend } = events[39];
  assert.ok(spend);
  const pending = { height: 110, tip: events[80].tip, chainwork: 'de'.padStart(64, '0'), pending: 1 };
  checkRecovery(events, pending, spend);

  const { tip } = events[97];
  const { utxoHash } = events[99];
  for (const value of [tip, utxoHash]) {
    assert.match(value, /^(?!0{64}$)[0-9a-f]{64}$/);
    assert.notEqual(value, events[0].tip);
  }
  const active = { height: 111, tip, chainwork: 'e0'.padStart(64, '0'), pending: 0 };
  assert.deepEqual(events[97], { ...events[69], event: 'mine-pool', ...active });
  // The balances must match the first successful 109 settlement. Both
  // earlier inclusions remain inactive and C must report one debit.
  const debit = {
    txid: spend.txid, sends: 1, debitSats: spend.amountSats, feeSats: spend.feeSats,
    changeSats: spend.changeSats, confirmations: 1, blockHash: tip,
  };
  const confirmed = events.slice(79, 82).map((row, index) => ({
    ...row, ...active, event: 'pool-confirmed', utxoHash, previous: pending.tip,
    tipTransactions: 2, confirmations: 1,
    ...(row.id !== 'B' && {
      spendableSats: events[70 + index].spendableSats, pendingSats: 0, walletConfirmations: 1,
    }),
    ...(row.id === 'C' && { debit }),
  }));
  assert.deepEqual(events.slice(98, 101), confirmed);
  const halts = events.slice(101).map(row => {
    const { height, tip, chainwork, pending: count } = row;
    assert.deepEqual({ height, tip, chainwork, pending: count }, active);
    return { ...row, ...pending };
  });
  return { ids: [tip, utxoHash], run: { ...trial, events: [...events.slice(0, 84), ...halts], controller } };
}

function independent(ids) {
  assert.equal(new Set(ids).size, ids.length, 'Expected independent pool recovery observations');
  return ids;
}

export function verifyPool(trial, vm, fork) {
  const { run, ids } = project(trial);
  return independent([...verifyRevoked(run, vm, fork), ...ids]);
}

export function verifyPoolTrials(read, suffix = '') {
  return verifyPoolPrefixes(name => ({ run: read(name), ids: [] }), suffix);
}

export function verifyPoolPrefixes(read, suffix) {
  const ids = verifyRevokedPrefixes(name => {
    const { run, ids: continuation } = read(name);
    const prefix = project(run);
    return { run: prefix.run, ids: [...prefix.ids, ...continuation] };
  }, suffix);
  independent([...ids, ...archivedRevokedIds()]);
  return ids;
}

function readArchive(name) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.30/${name}.json`, import.meta.url)));
}

// Each control ends at 110. The four extended runs also contribute the
// independently mined block and UTXO digest at 111.
export function archivedPoolIds() {
  const ids = [];
  for (const fork of ['A', 'C']) {
    const id = fork.toLowerCase();
    const control = readArchive(`control-${id}-proc`);
    checkSpendingGuest(control.source_sha256, 30);
    ids.push(...verifyRevoked(control, false, fork));
    for (const vm of [false, true]) {
      const name = `fork-${id}-${vm ? 'vm' : 'proc'}`;
      ids.push(...verifyPool(readArchive(name), vm, fork));
    }
  }
  return independent(ids);
}

export function verifyControls(read = readArchive) {
  const ids = verifyRevokedTrials(name => {
    const trial = read(name.replace('fork-', 'control-'));
    checkSpendingGuest(trial?.source_sha256, 30);
    return trial;
  }, '-proc');
  independent([...ids, ...archivedRevokedIds()]);
  return ids;
}

export function verifyArchive(read = readArchive) {
  const ids = verifyPoolTrials(read);
  independent([...ids, ...verifyControls(read)]);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified recovery of the original signed return after B lost its pool and the single debit at 111.');
}
