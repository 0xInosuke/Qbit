import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyPayerReorg, verifyPendingReorg } from '../lab/verify-payer-reorg.mjs';

function load(vm, scenario = '11/pending') {
  const mode = vm ? 'vm' : 'proc';
  const path = `../evidence/v0.11-dev.${scenario}-${mode}.json`;
  return JSON.parse(readFileSync(new URL(path, import.meta.url)));
}

function rejects(changes, vm = false) {
  const original = load(vm);
  for (const change of changes) {
    const report = structuredClone(original);
    const row = (id, event, occurrence = 0) =>
      report.events.filter(entry => entry.id === id && entry.event === event)[occurrence];
    change(row, report.events);
    assert.throws(() => verifyPendingReorg(report, vm), String(change));
  }
}

test('the pending return uses independent payments and branches in processes and VMs', () => {
  const ids = [false, true].flatMap(vm => verifyPendingReorg(load(vm), vm));
  assert.equal(new Set(ids).size, ids.length);
});

test('return before mining and return after mining require distinct event sequences', () => {
  for (const vm of [false, true]) {
    const early = load(vm);
    const late = load(vm, '10/reorg');
    verifyPayerReorg(late, vm);
    assert.throws(() => verifyPendingReorg(late, vm));
    assert.throws(() => verifyPayerReorg(early, vm));
    assert.throws(() => verifyPendingReorg({ ...early, events: late.events }, vm));
    assert.throws(() => verifyPayerReorg({ ...late, events: early.events }, vm));
  }
});

test('the controller and payer guest must come from the same supported source revision', () => {
  const early = load(true);
  const late = load(true, '10/reorg');
  const current = early.source_sha256;
  const previous = late.source_sha256;
  const controller = 'lab/payer-reorg.py';
  const guest = 'lab/payer-reorg-guest.mjs';
  for (const path of [controller, guest]) {
    assert.notEqual(current[path], previous[path]);
    const mixed = { ...current, [path]: previous[path] };
    assert.throws(() => verifyPendingReorg({ ...early, source_sha256: mixed }, true));
    assert.throws(() => verifyPayerReorg({ ...late, source_sha256: mixed }, true));
  }
  const swapped = { ...current, [controller]: current[guest], [guest]: current[controller] };
  assert.throws(() => verifyPendingReorg({ ...early, source_sha256: swapped }, true));
  assert.throws(() => verifyPendingReorg({ ...early, source_sha256: previous }, true));
});

test('the signed payment returns to the pool before the payer wallet loads', () => {
  rejects([
    row => row('A', 'resume-pending').poolBeforeLoad = false,
    row => row('A', 'resume-pending').loadedAfterSync = false,
    row => row('A', 'resume-pending').pending = 0,
    row => row('A', 'resume-pending').blockBytes = 0,
    row => row('A', 'resume-pending').txSentBytes++,
    row => row('A', 'resume-pending').txReceivedBytes++,
    row => row('A', 'resume-pending').signedDigest = row('A', 'pending').txid,
    row => row('A', 'resume-pending').utxoHash = row('A', 'audit 102').utxoHash,
    row => row('A', 'resume-pending').replacedBy = row('A', 'crash').lastTip,
    row => row('A', 'resume-pending').oldDepth = 1,
  ]);
});

test('loading the payer wallet preserves a positive mempool sequence', () => {
  rejects([
    row => row('A', 'resume-pending').sequenceAfterLoad++,
    row => {
      const resume = row('A', 'resume-pending');
      resume.sequenceBeforeLoad = 0;
      resume.sequenceAfterLoad = 0;
    },
  ]);
});

test('locked wallets show only pending change and credit when A returns at height 103', () => {
  rejects([
    row => row('A', 'resume-pending').walletBlock = row('A', 'crash').lastTip,
    row => row('A', 'resume-pending').walletConfirmations = 1,
    row => row('A', 'resume-pending').balance = row('A', 'audit 102').balance,
    row => row('A', 'resume-pending').balance.locked = false,
    row => row('A', 'resume-pending').balance.pendingSats--,
    row => row('A', 'resume-pending').balance.reserve--,
    row => row('C', 'audit 103', 1).wallet = row('C', 'audit 104').wallet,
    row => row('C', 'audit 103', 1).wallet.pendingSats *= 2,
    row => row('B', 'audit 103', 1).oldInputOnChain = false,
    row => row('B', 'audit 103', 1).creditedOnChain = true,
  ]);
});

test('both peers recheck the rollback with A connected before B mines', () => {
  rejects([
    row => row('A', 'resume-pending').boot = row('B', 'ready').boot,
    row => row('A', 'resume-pending').channels = [row('C', 'ready').ip],
    row => row('B', 'audit 103', 1).channels = row('B', 'audit 103').channels,
    row => row('B', 'confirm', 1).connections--,
    row => row('C', 'audit 103', 1).utxoHash = row('C', 'audit 104').utxoHash,
    (row, events) => events.splice(events.indexOf(row('C', 'audit 103', 1)), 1),
    (row, events) => {
      const resume = events.indexOf(row('A', 'resume-pending'));
      const mine = events.indexOf(row('B', 'confirm', 1));
      [events[resume], events[mine]] = [events[mine], events[resume]];
    },
  ], true);
});

test('at height 104 the pending change settles once on the same tip as the recipient', () => {
  rejects([
    row => row('A', 'audit 104').walletBlock = row('A', 'crash').lastTip,
    row => row('A', 'audit 104').utxoHash = row('A', 'resume-pending').utxoHash,
    row => row('A', 'audit 104').balance.spendableSats -= 700_002_910,
    row => row('A', 'audit 104').balance.pendingSats = row('A', 'resume-pending').balance.pendingSats,
    row => row('A', 'audit 104').balance.locked = false,
    row => row('A', 'audit 104').signedDigest = row('A', 'pending').input,
    row => row('C', 'audit 104').wallet.spendableSats *= 2,
    (row, events) => events.splice(events.indexOf(row('A', 'audit 104')), 1),
  ]);
});
