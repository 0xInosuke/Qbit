import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { monitorRelay, relayReceipt } from '../lab/return-relay.mjs';

const options = {
  cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
};

test('an empty miner requires a pending return and the payer on the competing branch', () => {
  for (const args of [[], ['--recovery', 'confirmed'], ['--recovery', 'pending', '--fork', 'C']]) {
    const result = spawnSync('python3', ['-B', 'lab/spend.py', 'unused', 'unused', '--empty-miner', ...args], options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /requires --(recovery pending|fork A)/);
  }
});

// Supply the actual controller with local replies only. The passive path is
// a conditional input to this test, never an observation in a saved report.
const controller = String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, 'lab')
from spend import restore_relay

events = json.loads(Path('evidence/v0.12-dev.3/single-proc.json').read_text())['events']
def row(event):
    return next(e for e in events if e['event'] == event)

def replacement_link(replies):
    miner = replies.pop('relay-received')
    sender = replies['relay-sent']

    def status(peer):
        fields = ('id', 'height', 'tip', 'chainwork', 'pending', 'connections',
                  'networkactive', 'walletCount', 'walletLocked')
        return {field: peer[field] for field in fields if field in peer}

    # The original socket carries the transaction, but the controller has no
    # miner receipt until it verifies the retained payment on the new link.
    replies['receipt-interrupted'] = dict(status(miner), txReceivedBytes=5428, txSentBytes=0,
                                          delivery='unknown', samePeer=True)
    replies['return-disconnected'] = dict(status(sender), connections=0, networkactive=False,
                                          sendCalls=1, delivery='unknown')
    replies['miner-unlinked'] = dict(status(miner), connections=0, delivery='unknown')
    for event, peer in [('return-reconnected', sender), ('receipt-recovered', miner)]:
        replies[event] = dict(status(peer), sequence=2, txid=peer['txid'], signedDigest=peer['signedDigest'],
                              txReceivedBytes=0, txSentBytes=0, peerChanged=True)
    replies['return-reconnected'].update(sendCalls=1, delivery='unknown')
    replies['receipt-recovered'].update(delivery='received')

def scenario(mode, mutation=None):
    automatic = mode == 'early'
    controlled = mode == 'release'
    delivered = mode in ('late', 'release')
    reconnect = mode in ('reconnect', 'reconnect-timeout', 'reconnect-absent')
    lost = reconnect or mode in ('lost', 'timeout', 'absent')
    announcement = 'retry' if lost else mode if mode in ('retry', 'release') else 'none'
    commands = []
    replies = {name: row(name).copy() for name in ['relay-received', 'relay-sent', 'restore-payer']}
    replies['observe-relay'] = dict(replies['relay-received'], automatic=automatic, elapsedMs=15000, windowMs=15000)
    if not automatic:
        replies['observe-relay'].update(pending=0, sequence=1, txReceivedBytes=0, signedDigest=None, txid=None)
        sample = replies['relay-received'] if delivered else replies['observe-relay']
        replies['recheck-late' if controlled else 'recheck-relay'] = dict(
            sample, samePeer=True, retrySuppressed=delivered)
        if controlled:
            replies['release-return'] = dict(replies['relay-sent'], previewOnly=True, controlledRelease=True)
        if lost:
            pending = dict(replies['relay-sent'], delivery='unknown', sendCalls=1)
            replies['retry-without-reply'] = dict(pending, previewOnly=True, explicitRetry=True,
                                                 replyWithheld=True, outboundPaused=True)
            replies['receipt-pending'] = dict(replies['observe-relay'], samePeer=True, delivery='unknown')
            replies['resume-return'] = dict(pending, outboundPaused=False)
            replies['relay-sent']['replyWithheld'] = True
            if mode == 'absent':
                replies['relay-received'] = replies['receipt-pending'].copy()
        elif not delivered:
            replies['retry-return'] = dict(replies['relay-sent'], previewOnly=True, explicitRetry=True)
    replies['relay-sent'].update(announcement=announcement, sendCalls=int(announcement != 'none'))
    if reconnect:
        replacement_link(replies)
        if mode == 'reconnect-absent':
            replies['receipt-recovered'].update(pending=0, sequence=1, txid=None, signedDigest=None,
                                                delivery='unknown')
    if mutation:
        event, field, value = mutation
        replies[event][field] = value

    class Peer:
        def __init__(self, name):
            self.name = name
        def act(self, command):
            response = replies[command]
            assert response['id'] == self.name
            commands.append(command)
            if (mode, command) in [('timeout', 'relay-received'), ('reconnect-timeout', 'receipt-recovered')]:
                raise TimeoutError('no receipt')
            return response

    try:
        restore_relay([Peer(name) for name in 'ABC'], row('recovered'), controlled,
                      lost_reply=lost, reconnect=reconnect)
    except (RuntimeError, TimeoutError):
        return commands
    assert not mutation and not mode.endswith(('timeout', 'absent')), (mode, mutation)
    return commands

print(json.dumps([scenario(*case) for case in json.loads(sys.argv[1])]))
`;

function checkDecisions(cases) {
  const args = ['-B', '-c', controller, JSON.stringify(cases)];
  return JSON.parse(execFileSync('python3', args, options));
}

test('the miner recheck cancels a redundant retry after either late delivery path', () => {
  const end = ['relay-received', 'relay-sent', 'restore-payer'];
  const paths = checkDecisions([['early'], ['late'], ['retry'], ['release']]);
  assert.deepEqual(paths, [
    ['observe-relay', ...end],
    ['observe-relay', 'recheck-relay', ...end],
    ['observe-relay', 'recheck-relay', 'retry-return', ...end],
    ['observe-relay', 'release-return', 'recheck-late', ...end],
  ]);
});

test('invalid observations and ambiguous receipts stop before a retry or payer reconnection', () => {
  const cases = [
    ['retry', ['observe-relay', 'elapsedMs', 14999]],
    ['retry', ['observe-relay', 'connections', 2]],
    ['retry', ['observe-relay', 'txReceivedBytes', 5428]],
    ['retry', ['recheck-relay', 'samePeer', false]],
    ['retry', ['recheck-relay', 'sequence', 2]],
    ['retry', ['recheck-relay', 'signedDigest', 'unexpected']],
    ['late', ['recheck-relay', 'txid', 'substitute']],
    ['late', ['recheck-relay', 'retrySuppressed', false]],
    ['release', ['recheck-late', 'signedDigest', 'substitute']],
    ['release', ['release-return', 'controlledRelease', false]],
    ['retry', ['retry-return', 'explicitRetry', false]],
    ['early', ['relay-received', 'signedDigest', 'different']],
    ['retry', ['relay-sent', 'txSentBytes', 10856]],
    ['release', ['relay-sent', 'sendCalls', 2]],
    ['late', ['relay-sent', 'announcement', 'retry']],
  ];
  const paths = checkDecisions(cases);
  assert.equal(paths.length, cases.length);
  for (const [i, path] of paths.entries()) {
    const [mode, [event]] = cases[i];
    assert.equal(path.at(-1), event);
    assert.equal(path.includes('retry-return'), mode === 'retry' && ['retry-return', 'relay-sent'].includes(event));
  }
});

test('a missing miner receipt keeps the payer isolated without a second send', () => {
  const [delivered, timeout, absent] = checkDecisions([['lost'], ['timeout'], ['absent']]);
  const throughReceipt = [
    'observe-relay', 'recheck-relay', 'retry-without-reply', 'receipt-pending', 'resume-return', 'relay-received',
  ];
  assert.deepEqual(delivered, [...throughReceipt, 'relay-sent', 'restore-payer']);
  assert.deepEqual(timeout, throughReceipt);
  assert.deepEqual(absent, throughReceipt);
});

const reconnectPath = [
  'observe-relay', 'recheck-relay', 'retry-without-reply', 'receipt-pending', 'resume-return',
  'receipt-interrupted', 'relay-sent', 'return-disconnected', 'miner-unlinked',
  'return-reconnected', 'receipt-recovered',
];

test('the payer can rejoin only after the miner proves receipt on the replacement connection', () => {
  const [delivered, timeout, absent] = checkDecisions([
    ['reconnect'], ['reconnect-timeout'], ['reconnect-absent'],
  ]);
  assert.deepEqual(delivered, [...reconnectPath, 'restore-payer']);
  assert.deepEqual(timeout, reconnectPath);
  assert.deepEqual(absent, reconnectPath);
});

test('an inconsistent disconnect, repeated send or substituted receipt stops reconnection', () => {
  const faults = [
    ['receipt-interrupted', 'samePeer', false],
    ['receipt-interrupted', 'txReceivedBytes', 0],
    ['receipt-interrupted', 'txSentBytes', 5428],
    ['receipt-interrupted', 'delivery', 'received'],
    ['relay-sent', 'sendCalls', 2],
    ['relay-sent', 'replyWithheld', false],
    ['return-disconnected', 'networkactive', true],
    ['return-disconnected', 'connections', 1],
    ['return-disconnected', 'sendCalls', 2],
    ['return-disconnected', 'delivery', 'received'],
    ['miner-unlinked', 'connections', 1],
    ['miner-unlinked', 'networkactive', false],
    ['miner-unlinked', 'delivery', 'received'],
    ['return-reconnected', 'sendCalls', 2],
    ['return-reconnected', 'delivery', 'received'],
    ['receipt-recovered', 'delivery', 'unknown'],
  ];
  for (const event of ['return-reconnected', 'receipt-recovered']) {
    faults.push(
      [event, 'peerChanged', false], [event, 'txid', 'other'], [event, 'signedDigest', 'other'],
      [event, 'sequence', 3], [event, 'txReceivedBytes', 5428], [event, 'txSentBytes', 5428],
      [event, 'connections', 2], [event, 'pending', 0],
    );
  }
  const paths = checkDecisions(faults.map(fault => ['reconnect', fault]));
  assert.equal(paths.length, faults.length);
  for (const [i, [event, field]] of faults.entries()) {
    assert.deepEqual(paths[i], reconnectPath.slice(0, reconnectPath.indexOf(event) + 1), event + ' ' + field);
  }
});

test('the controller rejects inconsistent sender state or an unproven pause', () => {
  const faults = [
    ['retry-without-reply', 'sendCalls', true],
    ['retry-without-reply', 'walletLocked', false],
    ['retry-without-reply', 'replyWithheld', false],
    ['retry-without-reply', 'delivery', 'received'],
    ['retry-without-reply', 'outboundPaused', false],
    ['receipt-pending', 'samePeer', false],
    ['receipt-pending', 'txReceivedBytes', 5428],
    ['receipt-pending', 'delivery', 'received'],
    ['resume-return', 'outboundPaused', true],
    ['resume-return', 'sendCalls', 2],
    ['resume-return', 'signedDigest', 'other'],
    ['relay-received', 'txid', 'other'],
    ['relay-sent', 'replyWithheld', false],
  ];
  const paths = checkDecisions(faults.map(fault => ['lost', fault]));
  assert.deepEqual(paths.map(path => path.at(-1)), faults.map(([event]) => event));
});

test('a lost reply requires an empty miner and cannot be combined with a late release', () => {
  for (const extra of [[], ['--empty-miner', '--late-relay']]) {
    const args = ['-B', 'lab/spend.py', 'unused', 'unused', '--fork', 'A', '--recovery', 'pending',
      '--lost-reply', ...extra];
    const result = spawnSync('python3', args, options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--lost-reply requires --empty-miner|not allowed with argument/);
  }
});

test('reconnection requires a lost reply and an empty miner', () => {
  for (const extra of [[], ['--empty-miner'], ['--empty-miner', '--late-relay'], ['--lost-reply']]) {
    const args = ['-B', 'lab/spend.py', 'unused', 'unused', '--fork', 'A', '--recovery', 'pending',
      '--reconnect-reply', ...extra];
    const result = spawnSync('python3', args, options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--reconnect-reply requires --lost-reply|--lost-reply requires --empty-miner/);
  }
});

test('the pre-delivery cut and second announcement each require an explicit opt-in', () => {
  const base = ['-B', 'lab/spend.py', 'unused', 'unused', '--fork', 'A', '--recovery', 'pending', '--empty-miner'];
  for (const [args, message] of [
    [['--drop-before-delivery'], /--drop-before-delivery requires --lost-reply/],
    [['--lost-reply', '--reannounce-on-empty'], /--reannounce-on-empty requires --drop-before-delivery/],
    [['--lost-reply', '--reconnect-reply', '--reannounce-on-empty'], /requires --drop-before-delivery/],
    [['--lost-reply', '--reconnect-reply', '--drop-before-delivery'], /not allowed with argument/],
    [['--lost-reply', '--drop-before-delivery', '--reann'], /unrecognized arguments: --reann/],
    [['--defer-until-recheck'], /--defer-until-recheck requires --reannounce-on-empty/],
    [['--lost-reply', '--drop-before-delivery', '--defer-until-recheck'], /requires --reannounce-on-empty/],
    [['--reannounce-on-empty', '--defer-until-recheck'], /requires --drop-before-delivery/],
    [['--drop-before-delivery', '--reannounce-on-empty', '--defer-until-recheck'], /requires --lost-reply/],
  ]) {
    const result = spawnSync('python3', [...base, ...args], options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
  }
});

test('dispatch after the recheck requires a single timing and an explicit fallback', () => {
  const base = ['-B', 'lab/spend.py', 'unused', 'unused', '--fork', 'A', '--recovery', 'pending',
    '--empty-miner', '--lost-reply', '--drop-before-delivery'];
  for (const [args, message] of [
    [['--defer-past-recheck'], /--defer-past-recheck requires --reannounce-on-empty/],
    [['--reannounce-on-empty', '--defer-past-recheck', '--defer-until-recheck'], /not allowed with argument/],
    [['--reannounce-on-empty', '--defer-past'], /unrecognized arguments: --defer-past/],
  ]) {
    const result = spawnSync('python3', [...base, ...args], options);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
  }
});

// Feed the complete controller saved replies in order, including shutdown.
// No daemon runs here. A command sent to the wrong peer fails the test.
const dropController = String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, 'lab')
from spend import exercise

# Test the ordinary recheck with a positive receipt as a conditional input.
# Only the controlled cases claim an observed late payment.
def ordinary_arrival(events):
    rows = {e['event']: e for e in events}
    rows['recheck-replacement'].update(rows['relay-received'], event='recheck-replacement', retrySuppressed=True)
    rows['relay-sent']['sendCalls'] = 1
    events.remove(rows['reannounce-return'])

# Supply an unsolicited transfer to the ordinary fallback without
# injecting a second announcement or treating the bytes as a receipt.
def ordinary_transfer(events):
    rows = {e['event']: e for e in events}
    sent = rows['relay-sent']
    sent['sendCalls'] = 1
    rows['reannounce-return'].update(sendCalls=1, retrySuppressed=True, sequence=sent['sequence'],
                                     txSentBytes=sent['txSentBytes'], txReceivedBytes=sent['txReceivedBytes'])

def replay(mode, mutation=None):
    version, trial = 'v0.12-dev.7', mode
    relay = 'drop' if mode == 'control' else 'reannounce'
    if mode.startswith('arrival-'):
        version, trial = 'v0.12-dev.8', mode.removeprefix('arrival-')
        relay = 'reannounce' if trial == 'control' else 'arrival'
    if mode.startswith('race-'):
        version, trial = 'v0.12-dev.9', mode.removeprefix('race-')
        if trial == 'ordinary':
            trial = 'control'
        relay = 'reannounce' if trial == 'control' else 'race'
    if mode.startswith('ordinary-'):
        trial = 'double'
        relay = 'drop' if mode == 'ordinary-hold' else 'reannounce'
    source = Path('evidence', version, trial + '-proc.json')
    events = json.loads(source.read_text())['events']
    if mode.startswith('ordinary-'):
        ordinary_arrival(events)
    if mode == 'race-ordinary':
        ordinary_transfer(events)
    replies = iter(events)
    steps = []

    class Peer:
        def __init__(self, name):
            self.name = name

        def act(self, command):
            row = next(replies)
            assert (self.name, command) == (row['id'], row['event'])
            event = self.name + '.' + command.split()[0]
            steps.append(event)
            if mutation and event == mutation[0]:
                if mutation[1] == 'timeout':
                    raise TimeoutError('receipt unavailable')
                if mutation[1] == 'empty':
                    return dict(row, pending=0, sequence=1, txReceivedBytes=0, delivery='unknown',
                                txid=None, signedDigest=None, retrySuppressed=False)
                if mutation[1] == 'premature':
                    receipt = next(r for r in events if r['event'] == 'relay-received')
                    return dict(receipt, event=command, retrySuppressed=True)
                row[mutation[1]] = mutation[2]
            return row

    class Lab:
        boot = Peer
        def ready(self, peer):
            return peer.act('ready')

    try:
        exercise(Lab(), 'A', 'pending', trial != 'single', relay)
    except (RuntimeError, TimeoutError):
        assert mutation
        return steps[-1]
    assert mutation is None and next(replies, None) is None
    return steps[steps.index('B.receipt-pending'):]

print(json.dumps([replay(*args) for args in json.loads(sys.argv[1])]))
`;

function checkDrop(cases) {
  return JSON.parse(execFileSync('python3', ['-B', '-c', dropController, JSON.stringify(cases)], options));
}

test('the hold control shuts down unresolved and only opt-in permits another send and a block', () => {
  const [held, once, twice] = checkDrop([['control'], ['single'], ['double']]);
  const common = [
    'B.receipt-pending', 'C.drop-return', 'B.miner-unlinked', 'C.return-reconnected',
    'B.observe-replacement', 'B.recheck-replacement',
  ];
  const shutdown = ['C.halt', 'A.halt', 'B.halt'];
  assert.deepEqual(held, [...common, 'C.hold-return', ...shutdown]);
  assert.deepEqual(once, [
    ...common, 'C.reannounce-return', 'B.relay-received', 'C.relay-sent', 'A.restore-payer',
    'B.remine', 'A.reconfirmed', 'B.reconfirmed', 'C.reconfirmed', ...shutdown,
  ]);
  assert.deepEqual(twice, once);
});

test('the controller stops at the first inconsistent observation on either replacement path', () => {
  const mutations = [
    ['C.drop-return', 'discarded', false], ['C.drop-return', 'txSentBytes', 5428],
    ['C.drop-return', 'outboundPaused', true], ['B.miner-unlinked', 'pending', 1],
    ['C.return-reconnected', 'peerChanged', false], ['C.return-reconnected', 'sendCalls', 2],
    ['B.observe-replacement', 'elapsedMs', 14999], ['B.observe-replacement', 'peerChanged', false],
    ['B.observe-replacement', 'automatic', true], ['B.observe-replacement', 'txReceivedBytes', 5428],
    ['B.recheck-replacement', 'pending', 1], ['B.recheck-replacement', 'samePeer', false],
    ['B.recheck-replacement', 'delivery', 'received'], ['B.recheck-replacement', 'retrySuppressed', true],
    ['C.reannounce-return', 'signedDigest', 'changed'], ['C.reannounce-return', 'sendCalls', 3],
    ['C.reannounce-return', 'walletLocked', false], ['C.reannounce-return', 'samePeer', false],
    ['C.reannounce-return', 'delivery', 'received'], ['B.relay-received', 'timeout'],
    ['B.relay-received', 'delivery', 'unknown'], ['B.relay-received', 'txid', 'other'],
    ['B.relay-received', 'samePeer', false], ['C.relay-sent', 'samePeer', false],
    ['C.relay-sent', 'sendCalls', 1], ['C.relay-sent', 'txSentBytes', 10856],
  ];
  const hold = [
    ['C.hold-return', 'samePeer', false], ['C.hold-return', 'sendCalls', 2],
    ['C.hold-return', 'txSentBytes', 5428], ['C.halt', 'pending', 0],
    ['A.halt', 'networkactive', true], ['B.halt', 'pending', 1],
  ];
  const cases = [...mutations.map(m => ['double', m]), ...hold.map(m => ['control', m])];
  assert.deepEqual(checkDrop(cases), cases.map(([, [event]]) => event));
});

test('a late receipt stops the fallback with or without an explicit delay', () => {
  const [single, double, control, ordinary, hold] = checkDrop([
    ['arrival-single'], ['arrival-double'], ['arrival-control'], ['ordinary-retry'], ['ordinary-hold'],
  ]);
  const cut = [
    'B.receipt-pending', 'C.drop-return', 'B.miner-unlinked', 'C.return-reconnected', 'B.observe-replacement',
  ];
  const settlement = [
    'B.relay-received', 'C.relay-sent', 'A.restore-payer', 'B.remine',
    'A.reconfirmed', 'B.reconfirmed', 'C.reconfirmed', 'C.halt', 'A.halt', 'B.halt',
  ];
  assert.deepEqual(single, [...cut, 'C.release-deferred', 'B.recheck-arrival', ...settlement]);
  assert.deepEqual(double, single);
  assert.deepEqual(control, [...cut, 'B.recheck-replacement', 'C.reannounce-return', ...settlement]);
  assert.deepEqual(ordinary, [...cut, 'B.recheck-replacement', ...settlement]);
  assert.deepEqual(hold, ordinary);
});

test('an unsolicited receipt must match the original payment before any fallback decision', () => {
  const faults = [
    ['B.recheck-replacement', 'signedDigest', 'changed'], ['B.recheck-replacement', 'txid', 'other'],
    ['B.recheck-replacement', 'retrySuppressed', false], ['B.recheck-replacement', 'samePeer', false],
    ['B.recheck-replacement', 'delivery', 'unknown'], ['B.recheck-replacement', 'txReceivedBytes', 0],
    ['B.relay-received', 'samePeer', false], ['C.relay-sent', 'sendCalls', 2],
  ];
  for (const mode of ['ordinary-retry', 'ordinary-hold']) {
    assert.deepEqual(checkDrop(faults.map(fault => [mode, fault])), faults.map(([event]) => event));
  }
});

test('a deferred dispatch permits no early send or second attempt even on timeout', () => {
  const mutations = [
    ['C.defer-return', 'sendCalls', 1], ['C.defer-return', 'sendCalls', false],
    ['C.defer-return', 'replyWithheld', true], ['C.defer-return', 'dispatchDeferred', false],
    ['C.defer-return', 'previewOnly', false], ['C.defer-return', 'outboundPaused', false],
    ['C.defer-return', 'delivery', 'received'], ['C.defer-return', 'walletLocked', false],
    ['C.drop-return', 'sendCalls', 1], ['C.return-reconnected', 'sendCalls', 1],
    ['C.release-deferred', 'sendCalls', 2], ['C.release-deferred', 'replyWithheld', false],
    ['C.release-deferred', 'delivery', 'received'], ['C.release-deferred', 'explicitRetry', false],
    ['C.release-deferred', 'previewOnly', false], ['C.release-deferred', 'walletLocked', false],
    ['C.release-deferred', 'samePeer', false], ['C.release-deferred', 'signedDigest', 'changed'],
    ['B.recheck-arrival', 'timeout'], ['B.recheck-arrival', 'empty'],
    ['B.recheck-arrival', 'txid', 'other'], ['B.recheck-arrival', 'signedDigest', 'changed'],
    ['B.recheck-arrival', 'sequence', 3], ['B.recheck-arrival', 'retrySuppressed', false],
    ['B.recheck-arrival', 'delivery', 'unknown'], ['B.recheck-arrival', 'samePeer', false],
    ['B.recheck-arrival', 'txReceivedBytes', 10856], ['B.recheck-arrival', 'txSentBytes', 5428],
    ['B.relay-received', 'timeout'], ['B.relay-received', 'empty'], ['C.relay-sent', 'sendCalls', 2],
    ['C.relay-sent', 'samePeer', false], ['C.relay-sent', 'replyWithheld', false],
  ];
  const cases = mutations.map(mutation => ['arrival-double', mutation]);
  assert.deepEqual(checkDrop(cases), mutations.map(([event]) => event));
});

test('the sender checks for a transfer after the final empty read and before reuniting all peers', () => {
  const [single, double, control, ordinary] = checkDrop([
    ['race-single'], ['race-double'], ['race-control'], ['race-ordinary'],
  ]);
  const before = [
    'B.receipt-pending', 'C.drop-return', 'B.miner-unlinked', 'C.return-reconnected',
    'B.observe-replacement', 'B.recheck-replacement',
  ];
  const after = [
    'B.relay-received', 'C.relay-sent', 'A.restore-payer', 'B.remine',
    'A.reconfirmed', 'B.reconfirmed', 'C.reconfirmed', 'C.halt', 'A.halt', 'B.halt',
  ];
  assert.deepEqual(single, [...before, 'C.release-racing', 'C.guard-return', ...after]);
  assert.deepEqual(double, single);
  assert.deepEqual(control, [...before, 'C.reannounce-return', ...after]);
  assert.deepEqual(ordinary, control);
});

test('the race requires an empty check followed by one withheld dispatch', () => {
  const faults = [
    ['C.defer-return', 'sendCalls', 1], ['C.return-reconnected', 'sendCalls', 1],
    ['B.recheck-replacement', 'premature'], ['B.recheck-replacement', 'timeout'],
    ['B.recheck-replacement', 'retrySuppressed', true], ['B.recheck-replacement', 'samePeer', false],
    ['C.release-racing', 'sendCalls', 0], ['C.release-racing', 'sendCalls', 2],
    ['C.release-racing', 'previewOnly', false], ['C.release-racing', 'walletLocked', false],
    ['C.release-racing', 'samePeer', false], ['C.release-racing', 'signedDigest', 'changed'],
    ['C.release-racing', 'replyWithheld', false], ['C.release-racing', 'delivery', 'received'],
    ['C.release-racing', 'retrySuppressed', true], ['C.guard-return', 'retrySuppressed', false],
  ];
  assert.deepEqual(checkDrop(faults.map(f => ['race-single', f])), faults.map(([event]) => event));
});

test('suppression requires exact sender traffic followed by the independent miner receipt', () => {
  for (const [mode, guard] of [['race-double', 'C.guard-return'], ['race-ordinary', 'C.reannounce-return']]) {
    const faults = [
      [guard, 'timeout'], [guard, 'sendCalls', true], [guard, 'sendCalls', 2],
      [guard, 'delivery', 'received'], [guard, 'retrySuppressed', 1], [guard, 'sequence', 3],
      [guard, 'replyWithheld', true], [guard, 'explicitRetry', false], [guard, 'previewOnly', false],
      [guard, 'txSentBytes', 0], [guard, 'txSentBytes', 10856], [guard, 'txReceivedBytes', 5428],
      [guard, 'signedDigest', 'changed'], [guard, 'txid', 'other'], [guard, 'samePeer', false],
      [guard, 'walletLocked', false], [guard, 'connections', 2], [guard, 'networkactive', false],
      ['B.relay-received', 'timeout'], ['B.relay-received', 'empty'], ['B.relay-received', 'samePeer', false],
      ['B.relay-received', 'signedDigest', 'changed'], ['B.relay-received', 'delivery', 'unknown'],
      ['B.relay-received', 'txReceivedBytes', 0], ['C.relay-sent', 'sendCalls', 2],
      ['C.relay-sent', 'replyWithheld', false], ['C.relay-sent', 'txSentBytes', 10856],
    ];
    assert.deepEqual(checkDrop(faults.map(f => [mode, f])), faults.map(([event]) => event));
  }
});

test('a controlled delivery requires the empty miner option', () => {
  const args = ['-B', 'lab/spend.py', 'unused', 'unused', '--fork', 'A', '--recovery', 'pending', '--late-relay'];
  const result = spawnSync('python3', args, options);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--late-relay requires --empty-miner/);
});

test('a miner receipt needs the original bytes from its sole inbound peer', async () => {
  const hex = '00ff';
  const payment = { txid: 'a'.repeat(64), signedDigest: createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex') };
  const peer = { version: 70016, inbound: true, relaytxes: true, bytesrecv_per_msg: { tx: 5428 }, bytessent_per_msg: {} };
  const pool = { txids: [payment.txid], mempool_sequence: 2 };
  const rpc = changes => async method => ({
    getrawmempool: pool, getrawtransaction: hex, getpeerinfo: [peer], ...changes,
  })[method];
  assert.deepEqual(await relayReceipt(rpc(), payment, true),
    { ...payment, sequence: 2, txReceivedBytes: 5428, txSentBytes: 0 });
  for (const change of [
    { getrawtransaction: '00fe' },
    { getrawmempool: { ...pool, txids: [payment.txid, payment.txid] } },
    { getrawmempool: { ...pool, mempool_sequence: 4 } },
    { getpeerinfo: [peer, peer] },
    { getpeerinfo: [{ ...peer, inbound: false }] },
    { getpeerinfo: [{ ...peer, bytesrecv_per_msg: {} }] },
  ]) await assert.rejects(relayReceipt(rpc(change), payment, true), assert.AssertionError);
});

const spend = {
  txid: 'a'.repeat(64),
  signedDigest: createHash('sha256').update(Buffer.from('00ff', 'hex')).digest('hex'),
};

// The first pool read is empty. A transaction arrives during the counter query.
function arrival({ replaceAt = Infinity, hex = '00ff', bytes = 5428, sequence = 2 } = {}) {
  let reads = 0;
  let links = 0;
  return monitorRelay(async method => {
    switch (method) {
      case 'getpeerinfo':
        return [{
          id: ++links >= replaceAt ? 8 : 7, version: 70016, inbound: true, relaytxes: true,
          bytesrecv_per_msg: { tx: reads > 0 ? bytes : 0 }, bytessent_per_msg: {},
        }];
      case 'getrawmempool':
        if (++reads === 1) return { txids: [], mempool_sequence: 1 };
        return { txids: [spend.txid], mempool_sequence: sequence };
      case 'getrawtransaction': return hex;
      default: assert.fail(method);
    }
  }, spend);
}

test('a second pool read resolves an arrival during the counter query', async () => {
  const miner = await arrival();
  assert.deepEqual(await miner.recheck(), {
    ...spend, txReceivedBytes: 5428, txSentBytes: 0, sequence: 2, samePeer: true, retrySuppressed: true,
  });
});

test('a payment already at the miner cannot serve as evidence of a held return', async () => {
  const miner = await arrival();
  await assert.rejects(miner.pendingReceipt(), assert.AssertionError);
});

test('a replaced link or inconsistent late arrival stops the decision', async () => {
  for (const change of [
    { replaceAt: 2 }, { replaceAt: 3 }, { replaceAt: 4 }, { hex: '00fe' }, { bytes: 0 }, { sequence: 3 },
  ]) {
    const miner = await arrival(change);
    await assert.rejects(miner.recheck(), assert.AssertionError);
  }
});
