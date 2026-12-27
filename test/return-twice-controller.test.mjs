import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const options = { cwd, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] };

test('invalid second interruption schedules fail before any node starts', () => {
  for (const [args, message] of [
    [['--fork', 'A', '--twice'], /--twice requires --recovery/],
    [['--fork', 'C', '--recovery', 'pending', '--twice'], /Recovery requires --fork A/],
    [['--recovery', 'confirmed', '--twice'], /Recovery requires --fork A/],
  ]) {
    const result = spawnSync('python3', ['-B', 'lab/spend.py', 'unused', 'unused', ...args], options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
  }
});

// Give the actual host controller recorded replies. Check where it stops,
// including whether it could have let the miner proceed or the gate open.
const script = String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, 'lab')
from spend import interrupt_sender

def replay(mode, mutation):
    rows = json.loads(Path('evidence/v0.12-dev.2', mode + '-proc.json').read_text())['events']
    start = next(i for i, row in enumerate(rows) if row['event'] == 'crash')
    replies = iter(rows[start:])
    commands = []

    class Peer:
        def __init__(self, name):
            self.name = name

        def act(self, command):
            row = next(replies)
            assert (row['id'], row['event']) == (self.name, command)
            commands.append(command)
            if mutation and command == mutation[0]:
                row[mutation[1]] = mutation[2]
            return row

    try:
        mined = interrupt_sender([Peer(name) for name in 'ABC'], rows[start - 1], mode, True)
    except RuntimeError:
        return commands[-1]
    assert mined['height'] == 105 and next(replies)['event'] == 'reconfirmed'
    return 'complete'

print(json.dumps([replay(sys.argv[1], change) for change in json.loads(sys.argv[2])]))
`;

test('the controller stops on a changed checkpoint before opening the return gate', () => {
  const changes = [
    ['crash-again', 'connections', 1],
    ['crash-again', 'forwarded', 1],
    ['crash-again', 'networkactive', true],
    ['crash-again', 'sequence', 3],
    ['still-down', 'connections', 2],
    ['cold-again', 'pending', 1],
    ['recovered-again', 'sequence', 3],
    ['recovered-again', 'forwarded', 1],
  ];
  for (const mode of ['pending', 'confirmed']) {
    const args = ['-B', '-c', script, mode, JSON.stringify([null, ...changes])];
    const results = execFileSync('python3', args, options);
    assert.deepEqual(JSON.parse(results), ['complete', ...changes.map(([event]) => event)]);
  }
});
