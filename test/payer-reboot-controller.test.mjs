import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Exercise the host checks with real temporary inodes and a simulated guest.
// The original payment and the peers' two ledgers stay outside the guest.
const driver = String.raw`
import json, sys, tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, 'lab')
from payer_reboot import RebootReport, check_restoration

original = dict(tip='old', height=102, chainwork=206, pending=0)
final = dict(tip='new', height=104, chainwork=210, pending=0)
sent = dict(txid='payment', input='funding', signedDigest='signed')
expected = (original, 'first', final, 'winning', sent)
payment = dict(**sent, verified=True, balance=dict(locked=True, spendableSats=4299997090))

def exercise(case, work, calls):
    cold = dict(**original, **payment, endpoint=7002, networkactive=False, connections=0,
                walletsBeforeLoad=0, noDump=True, walletBlock='old', utxoHash='first')
    synced = dict(**final, **payment, walletBlock='new', utxoHash='winning', networkactive=True,
                  connections=1, blockBytes=8900, txReceivedBytes=0, txSentBytes=0,
                  oldDepth=-1, previousTip='old', replacedBy='replacement')
    cold.update(case.get('cold', {}))
    synced.update(case.get('synced', {}))
    if 'vm' not in case:
        check_restoration(cold, synced, *expected)
        return

    lab = RebootReport()
    lab.work, lab.vm_mode = work, case['vm']
    data = work / ('A.img' if lab.vm_mode else 'A')
    create = data.touch if lab.vm_mode else data.mkdir
    create()
    lab.remember_storage()
    if 'replace' in case:
        # Keep the original inode allocated to rule out accidental inode reuse.
        original_data = data.rename(work / 'previous')
        if case['replace'] == 'symlink':
            data.symlink_to(original_data)
        else:
            create()

    lab.events = [dict(event='ready', endpoint=7001)]
    departed = SimpleNamespace(vm=SimpleNamespace(pid=1, poll=lambda: case.get('status', 0)))
    node = SimpleNamespace(vm=SimpleNamespace(pid=case.get('pid', 2)),
                           act=lambda command: calls.append(command) or synced)
    lab.boot = lambda name, **opts: calls.append(['boot', name, opts]) or node
    lab.ready = lambda guest, **opts: calls.append(['ready', opts]) or cold
    restored = lab.restore(departed, *expected)
    assert restored is node and lab.restored is node

def run(case):
    calls = []
    with tempfile.TemporaryDirectory() as directory:
        try:
            exercise(case, Path(directory), calls)
        except RuntimeError as error:
            return [str(error), calls]
    return ['ok', calls]

print(json.dumps([run(case) for case in json.loads(sys.argv[1])]))
`;

function run(cases) {
  return JSON.parse(execFileSync('python3', ['-B', '-c', driver, JSON.stringify(cases)], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000,
  }));
}

for (const vm of [false, true]) {
  const storage = vm ? 'VM image' : 'data directory';
  const startup = [['boot', 'A', vm ? {} : { restored: true }], ['ready', vm ? { restored: true } : {}]];

  test(`payer ${storage} must be the original object before boot`, () => {
    assert.deepEqual(run([{ vm }, { vm, replace: 'other' }, { vm, replace: 'symlink' }, { vm, status: null }]), [
      ['ok', [...startup, 'resync']], ['payer storage replaced before boot', []],
      ['unexpected payer storage', []], ['first payer is still active', []],
    ]);
  });

  test(`a reused process or wrong ledger on the ${storage} stops recovery before resync`, () => {
    const invalid = [
      { tip: 'new' }, { utxoHash: 'winning' }, { networkactive: true }, { walletsBeforeLoad: 1 },
      { connections: 1 }, { signedDigest: 'other' }, { balance: { locked: false } }, { verified: false },
    ];
    const cases = [{ vm, pid: 1 }, ...invalid.map(cold => ({ vm, cold }))];
    if (!vm) cases.push({ vm, cold: { endpoint: 7001 } });
    for (const [result, calls] of run(cases)) {
      assert.notEqual(result, 'ok');
      assert.deepEqual(calls, startup);
    }
  });
}

function reject(cases) {
  const [[control], ...results] = run([{}, ...cases]);
  assert.equal(control, 'ok');
  results.forEach(([result], index) => assert.notEqual(result, 'ok', JSON.stringify(cases[index])));
}

test('the locked payer must match each peer ledger and the original signed payment', () => {
  const mutations = [
    { verified: false }, { balance: { locked: false } }, { txid: 'other' }, { input: 'other' },
    { signedDigest: 'other' }, { pending: 1 }, { walletBlock: 'unrelated' }, { utxoHash: 'other' },
  ];
  reject(mutations.flatMap(change => [{ cold: change }, { synced: change }, { cold: change, synced: change }]));
});

test('recovery must replace the old block without a second debit or transaction relay', () => {
  const cold = [{ networkactive: true }, { connections: 1 }, { walletsBeforeLoad: 1 }, { noDump: false }];
  const synced = [
    { connections: 2 }, { networkactive: false }, { blockBytes: 0 }, { txReceivedBytes: 1 }, { txSentBytes: 1 },
    { oldDepth: 1 }, { previousTip: 'new' }, { replacedBy: 'old' }, { balance: { locked: true, spendableSats: 0 } },
  ];
  reject([...cold.map(change => ({ cold: change })), ...synced.map(change => ({ synced: change }))]);
});
