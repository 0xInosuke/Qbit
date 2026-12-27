import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

// Keep the real workers, pipes and private journal. Only the guest replies
// come from an earlier trial. Duplicate the final pair for the interruption.
const scenario = String.raw`
from contextlib import ExitStack
import json
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

sys.path.insert(0, 'lab')
import mixed_trial
from interrupted_trial import InterruptedSupervisor

fault, fork = sys.argv[1:]
archive = Path('evidence/v0.12-dev.15', f'fork-{fork.lower()}-proc.json')
trial = json.loads(archive.read_bytes())
events = trial['events']
_, retry, final = trial['controller']['steps']
earlier_utxo = events[retry['reads'][0]]['utxoHash']
miner, wallet = final['reads']
assert earlier_utxo != events[miner]['utxoHash']
events[miner:miner] = [events[miner].copy(), events[wallet].copy()]
# B indexes block 105 on the first call. A fresh request at the same
# tip can serve the existing index without reading another block.
assert events[miner]['index']['readBlocks'] == 1
fresh_miner = events[miner + 2]
events[miner + 2] = dict(fresh_miner, index=dict(fresh_miner['index'], readBlocks=0))
start = next(i for i, row in enumerate(events) if row['id'] == 'C' and row['event'] == 'spend-pending')
lab = SimpleNamespace(events=events[:start])
workers = {}
delivered = []
injected = False

# Compare by object identity. A discarded response has the same contents
# as the fresh one and must never cross either worker's pipe.
send = mixed_trial.send
def trace(child, row):
    if 'event' in row:
        assert row is lab.events[-1]
        delivered.append(len(lab.events) - 1)
    send(child, row)
mixed_trial.send = trace

class Guest:
    def __init__(self, name):
        self.name = name

    def act(self, command):
        global injected
        i = len(lab.events)
        row = events[i]
        assert (row['id'], row['event']) == (self.name, command)
        if i >= miner and command == 'reconfirmed':
            workers[i] = supervisor.child
        if (i == miner and fault == 'skip-block') or (i == miner + 2 and fault == 'reread'):
            row = dict(row, index=dict(row['index'], readBlocks=1 if fault == 'reread' else 0))
            injected = True
        if i == miner + 2 and fault == 'boolean':
            row = dict(row, index=dict(row['index'], readBlocks=False))
            injected = True
        if i == miner + 1 and fault == 'exit':
            workers[miner].terminate()
            assert workers[miner].wait(timeout=5) == -signal.SIGTERM
            injected = True
        if i == miner + 1 and fault == 'wrong-payment':
            row = dict(row, spend=row['credit'])
            injected = True
        if (i == miner + 1 and fault == 'discard') or (i == miner + 2 and fault == 'restart'):
            copy = path.with_name('replacement.json')
            copy.write_bytes(path.read_bytes())
            copy.chmod(0o600)
            copy.replace(path)
            injected = True
        if (i == miner + 2 and fault == 'miner') or (i == wallet + 2 and fault == 'wallet'):
            row = dict(row, utxoHash=earlier_utxo)
            injected = True
        lab.events.append(row)
        return row

with TemporaryDirectory() as directory, ExitStack() as stack:
    path = Path(directory) / 'intent.json'
    supervisor = InterruptedSupervisor(lab, stack, path, fork)
    supervisor.nodes = {name: Guest(name) for name in 'ABC'}
    try:
        while len(lab.events) < len(events):
            row = events[len(lab.events)]
            supervisor.route(supervisor.nodes[row['id']], row['event'])
    except RuntimeError as error:
        assert injected and json.loads(path.read_bytes()) == supervisor.before
        assert miner + 1 not in delivered
        if fault == 'wallet':
            assert delivered[-1] == wallet + 2
        print(error)
    else:
        assert fault == 'none'
        original, fresh = workers[miner], workers[miner + 2]
        assert original.returncode == -signal.SIGKILL and fresh.returncode == 0
        assert original is not fresh and fresh is workers[wallet + 2]
        assert original.stdin is not fresh.stdin and original.stdout is not fresh.stdout
        assert [i for i in delivered if i >= miner] == [miner, miner + 2, wallet + 2]
        assert [step['exit'] for step in supervisor.steps] == [75, 76, -signal.SIGKILL, 0]
        assert supervisor.steps[2]['reads'] == [miner]
        assert supervisor.steps[3]['reads'] == [miner + 2, wallet + 2]
        assert supervisor.interruption == dict(signal='SIGKILL', checkpoint='after-miner-before-wallet-reply',
                                               wallet=supervisor.online, discarded=miner + 1)
        assert json.loads(path.read_bytes()) == dict(supervisor.before, state='confirmed',
                                                    blockHash=events[-1]['tip'], height=105)
        print('confirmed')
`;

for (const [fault, title, expected] of [
  ['none', 'a replacement observer reads both nodes on fresh pipes after SIGKILL', 'confirmed'],
  ['exit', 'an early worker exit cannot count as the planned interruption', 'controller did not exit on SIGKILL'],
  ['wrong-payment', 'the withheld wallet reply must refer to the original return', 'unexpected withheld wallet observation'],
  ['discard', 'journal replacement while withholding the wallet reply stops recovery', 'premature journal change'],
  ['restart', 'journal replacement during the new miner read stops recovery', 'premature journal change'],
  ['skip-block', 'the first miner read must index block 105', 'miner changed during observer restart'],
  ['reread', 'the fresh miner read must reuse the updated index', 'miner changed during observer restart'],
  ['boolean', 'a boolean cannot substitute for a zero block count', 'miner changed during observer restart'],
  ['miner', 'a new miner reply cannot fall back to the interrupted read', 'miner changed during observer restart'],
  ['wallet', 'a conflicting wallet reply cannot fall back to the discarded reply', 'unexpected controller message'],
]) {
  test(title, () => {
    for (const fork of ['A', 'C']) {
      const result = execFileSync('python3', ['-I', '-B', '-c', scenario, fault, fork], {
        cwd: new URL('../', import.meta.url), encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
      });
      assert.equal(result.trim(), expected);
    }
  });
}
