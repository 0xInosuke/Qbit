import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// The host keeps its original send and peer ledgers independently of A's
// replies. Exercise both recovery checkpoints without starting any daemon.
const driver = String.raw`
import json, sys
sys.path.insert(0, 'lab')
from payer_reboot import check_pending, check_settled

payment = dict(txid='debit', input='reward', signedDigest='signed')
funds = dict(locked=True, reserve=14, spendableSats=4299997090, pendingSats=0)
sent = dict(**payment, balance=dict(locked=True, reserve=14, spendableSats=0, pendingSats=4299997090))
branch = dict(tip='fork', height=103, chainwork=208, pending=1)
final = dict(tip='winner', height=104, chainwork=210, pending=0)
link = dict(networkactive=True, connections=1, txSentBytes=0, txReceivedBytes=0, verified=True)

def accepted(case):
    cold = dict(**payment, tip='old', height=102, pending=0, chainwork=206, balance=funds,
                walletBlock='old', utxoHash='first', verified=True, networkactive=False, connections=0)
    pending = dict(**branch, **link, **sent, utxoHash='rollback', previousTip='old',
                   replacedBy='replacement', oldDepth=-1, commonAncestor='ancestor',
                   blockBytes=538, sequenceBefore=8, sequence=9, walletConfirmations=0)
    settled = dict(**final, **link, **payment, balance=funds, utxoHash='last',
                   parent='fork', sequence=10, walletBlock='winner')
    for row, key in [(cold, 'cold'), (pending, 'pending'), (settled, 'settled')]:
        row.update(case.get(key, {}))
    try:
        if sys.argv[1] == 'pending':
            check_pending(cold, pending, branch, 'rollback', sent)
        else:
            check_settled(cold, pending, settled, final, 'last', sent)
    except RuntimeError:
        return False
    return True

print(json.dumps([accepted(case) for case in json.load(sys.stdin)]))
`;

function reject(stage, mutations, shared = false) {
  const cases = mutations.map(change => shared
    ? { cold: change, pending: change, settled: change }
    : { [stage]: change });
  const [control, ...results] = JSON.parse(execFileSync('python3', ['-B', '-c', driver, stage], {
    cwd: new URL('../', import.meta.url), input: JSON.stringify([{}, ...cases]), encoding: 'utf8', timeout: 10_000,
  }));
  assert.equal(control, true);
  assert.equal(results.length, cases.length);
  results.forEach((accepted, i) => assert.equal(accepted, false, JSON.stringify(cases[i])));
}

for (const stage of ['pending', 'settled']) {
  test(`cold payer ${stage} state must match the original send even if all guest replies agree`, () => {
    const changed = [{ txid: 'other' }, { input: 'other' }, { signedDigest: 'other' }];
    reject(stage, changed);
    reject(stage, changed, true);
  });

  test(`cold payer ${stage} state requires one live peer, no tx relay and a verified ledger`, () => {
    reject(stage, [
      { networkactive: false }, { connections: 0 }, { connections: 2 }, { txReceivedBytes: 1 }, { txSentBytes: 1 },
      { verified: false }, { tip: 'old' }, { utxoHash: 'first' }, { chainwork: 206 }, { height: 102 },
    ]);
  });
}

test('returning at 103 moves the original change to pending exactly once', () => {
  reject('pending', [
    { sequenceBefore: 0, sequence: 1 }, { sequenceBefore: true, sequence: 2 },
    { sequenceBefore: 7.5, sequence: 8.5 }, { sequence: 8 }, { sequence: 10 }, { pending: 2 },
    { walletConfirmations: 1 }, { walletBlock: 'old' }, { oldDepth: 1 }, { previousTip: 'other' },
    { replacedBy: 'old' }, { blockBytes: 0 },
    { balance: { locked: true, reserve: 14, pendingSats: 4299997090, spendableSats: 4299997090 } },
  ]);
});

test('settling at 104 requires one removal and one credit on the direct successor of 103', () => {
  reject('settled', [
    { sequence: 9 }, { sequence: 11 }, { pending: 1 }, { parent: 'replacement' }, { walletBlock: 'old' },
    { balance: { locked: true, reserve: 14, pendingSats: 0, spendableSats: 8599994180 } },
  ]);
});
