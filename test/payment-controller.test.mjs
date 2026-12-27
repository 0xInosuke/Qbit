import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const cwd = new URL('../', import.meta.url);
const worker = ['-I', '-B', 'lab/payment_controller.py'];
const line = row => JSON.stringify(row) + '\n';
const dispatch = { node: 'C', command: 'retry-without-reply' };

// Archived replies act as fixtures only. Live runs obtain new evidence from the miner.
function fixture(t, hold = false, name = hold ? '7/control-proc' : '5/single-proc') {
  const source = new URL(`evidence/v0.12-dev.${name}.json`, cwd);
  const { events } = JSON.parse(readFileSync(source, 'utf8'));
  const start = events.findIndex(row => row.event === dispatch.command);
  const { txid, signedDigest } = events[start];
  const end = events.findIndex(row => row.event === (hold ? 'hold-return' : 'relay-sent'));
  const rows = events.slice(start + 1, end + 1);
  const dir = mkdtempSync(join(tmpdir(), 'qbit-controller-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'payment.json');
  const journal = state => line({ signedDigest, state, txid, version: 1 });
  const payment = { txid, signedDigest };
  return { dir, path, payment, rows, journal };
}

function run(mode, path, rows = []) {
  const result = spawnSync('python3', [...worker, mode, path], {
    cwd, encoding: 'utf8', timeout: 5000, input: rows.map(line).join(''),
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const messages = result.stdout.split('\n').filter(Boolean).map(row => JSON.parse(row));
  if (result.status !== 0) {
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'Payment controller stopped without confirming delivery.\n');
    assert.ok(messages.every(row => !row.result && row.command !== 'retry-return'));
  }
  return { messages, ok: result.status === 0 };
}

function pending(path, journal) {
  writeFileSync(path, journal('unknown'), { mode: 0o600, flag: 'wx' });
}

function expectReadOnlyRecovery(messages, rows, first = 'receipt-pending') {
  assert.deepEqual(messages, rows.map(({ id, event }) => ({ node: id, command: event })));
  assert.equal(messages[0].command, first);
  assert.ok(messages.every(({ command }) => !command.startsWith('retry')));
}

test('the payment intent survives a kill before the first reply and cannot dispatch twice', async t => {
  const { dir, path, payment, rows, journal } = fixture(t);
  const first = spawn('python3', [...worker, 'begin', path], { cwd, timeout: 5000 });
  const closed = once(first, 'close');
  const lines = createInterface({ input: first.stdout });
  first.stdin.write(line(payment));
  try {
    const command = await Promise.race([
      once(lines, 'line').then(([value]) => JSON.parse(value)),
      closed.then(() => assert.fail('controller exited before the send')),
    ]);
    assert.deepEqual(command, dispatch);
    assert.deepEqual(readdirSync(dir), ['payment.json']);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
  } finally {
    first.kill('SIGKILL');
    lines.close();
  }
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  const noSend = { ok: false, messages: [] };
  assert.deepEqual(run('begin', path, [payment]), noSend);
  const { ok, messages } = run('recover', path, rows);
  assert.ok(ok);
  assert.deepEqual(messages.pop(), { result: 'received' });
  expectReadOnlyRecovery(messages, rows);
  assert.equal(readFileSync(path, 'utf8'), journal('received'));
  assert.deepEqual(run('recover', path, rows), noSend);
  assert.deepEqual(run('begin', path, [payment]), noSend);
  assert.equal(readFileSync(path, 'utf8'), journal('received'));
});

test('the submission response alone never settles an intent', t => {
  const { path, payment, journal } = fixture(t);
  const answer = { result: 'received' };
  assert.deepEqual(run('begin', path, [payment, answer]), { ok: false, messages: [dispatch] });
  assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
});

test('concurrent controllers can issue only one request for the same journal', async t => {
  const { path, dir, payment, journal } = fixture(t);
  async function begin() {
    const child = spawn('python3', [...worker, 'begin', path], { cwd, timeout: 5000 });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    // EOF leaves the winning dispatch unresolved. The other writer must
    // stop at exclusive journal creation without asking C to dispatch.
    child.stdin.end(line(payment));
    assert.deepEqual(await closed, [1, null]);
    return output ? JSON.parse(output) : null;
  }
  const results = await Promise.all([begin(), begin()]);
  assert.deepEqual(results.filter(Boolean), [dispatch]);
  assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
  assert.deepEqual(readdirSync(dir), ['payment.json']);
});

test('a valid receipt cannot overwrite a different intent during reconciliation', async t => {
  const { path, rows, journal } = fixture(t);
  pending(path, journal);
  const child = spawn('python3', [...worker, 'recover', path], { cwd, timeout: 5000 });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const replacement = line({ ...JSON.parse(journal('unknown')), txid: 'b'.repeat(64) });
  const requests = [];
  for await (const value of lines) {
    const request = JSON.parse(value);
    if (request.command === 'relay-sent') writeFileSync(path, replacement);
    const response = rows[requests.length];
    requests.push(request);
    if (response) child.stdin.write(line(response));
  }
  assert.deepEqual(await closed, [1, null]);
  expectReadOnlyRecovery(requests, rows);
  assert.equal(readFileSync(path, 'utf8'), replacement);
});

test('the supervisor rejects an unpinned executable and preserves an existing report', t => {
  const { dir, path } = fixture(t);
  const runTrial = () => spawnSync('python3', [
    '-B', 'lab/controller_trial.py', process.execPath, path, '--mode', 'single',
  ], { cwd, encoding: 'utf8', timeout: 5000 });
  const unpinned = runTrial();
  assert.equal(unpinned.status, 1);
  assert.match(unpinned.stderr, /expected the guarded private P2P build/);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(path, 'previous report');
  const occupied = runTrial();
  assert.equal(occupied.status, 1);
  assert.match(occupied.stderr, /use a fresh report/);
  assert.equal(readFileSync(path, 'utf8'), 'previous report');
});

test('a dropped link keeps the original intent unresolved after a fresh empty check', t => {
  const { path, rows, journal } = fixture(t, true);
  pending(path, journal);
  const { ok, messages } = run('hold', path, rows);
  assert.ok(ok);
  assert.deepEqual(messages.pop(), { result: 'unknown' });
  expectReadOnlyRecovery(messages, rows);
  assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
});

test('the controller refuses malformed payment metadata before it writes or sends', t => {
  const { dir, path, payment } = fixture(t);
  for (const value of [{ ...payment, txid: null }, { ...payment, signedDigest: '00' },
    { ...payment, state: 'received' }, { txid: payment.txid }]) {
    assert.deepEqual(run('begin', path, [value]), { ok: false, messages: [] });
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('recovery rejects missing, ambiguous and unsafe records without issuing commands', t => {
  const { dir, path, rows, journal } = fixture(t);
  const reject = file => assert.deepEqual(run('recover', file, rows), { ok: false, messages: [] });
  reject(path);
  const bytes = journal('unknown');
  for (const invalid of [bytes.slice(0, 50), bytes + bytes, bytes.replace('1}', 'true}'),
    bytes.replace('{', '{"state":"received",'), bytes.replace('{', '{"extra":1,')]) {
    writeFileSync(path, invalid, { mode: 0o600 });
    reject(path);
    assert.equal(readFileSync(path, 'utf8'), invalid);
  }
  writeFileSync(path, bytes);
  chmodSync(path, 0o644);
  reject(path);
  chmodSync(path, 0o600);
  chmodSync(dir, 0o755);
  reject(path);
  chmodSync(dir, 0o700);
  symlinkSync(path, join(dir, 'symlink'));
  reject(join(dir, 'symlink'));
  linkSync(path, join(dir, 'other'));
  reject(path);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

test('an interrupted recovery never advances the record, even just after the miner receipt', t => {
  const { path, rows, journal } = fixture(t);
  pending(path, journal);
  for (let count = 0; count < rows.length; count++) {
    const { ok, messages } = run('recover', path, rows.slice(0, count));
    assert.equal(ok, false);
    expectReadOnlyRecovery(messages, rows.slice(0, count + 1));
    assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
  }
});

test('a second kill before checking the sender cannot turn a partial receipt into delivery', async t => {
  const { path, rows, journal } = fixture(t);
  pending(path, journal);
  const child = spawn('python3', [...worker, 'recover', path], { cwd, timeout: 5000 });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const requests = [];
  for await (const value of lines) {
    const request = JSON.parse(value);
    requests.push(request);
    if (request.command === 'relay-sent') {
      child.kill('SIGKILL');
      break;
    }
    child.stdin.write(line(rows[requests.length - 1]));
  }
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  expectReadOnlyRecovery(requests, rows);
  // The original recovery mode needs an empty first observation. A
  // nonempty pool must stop this scenario without authorizing a new send.
  const receipt = rows.find(row => row.event === 'relay-received');
  const first = { ...rows[0], ...receipt, event: 'receipt-pending' };
  const restart = run('recover', path, [first]);
  assert.equal(restart.ok, false);
  expectReadOnlyRecovery(restart.messages, rows.slice(0, 1));
  assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
});

// Derive the shape of a fresh read from an earlier trial's verified pool.
// The live supervisor always queries the miner again after the second kill.
function inspection(t, scenario, topology = 'proc') {
  const hold = scenario === 'control';
  const { path, rows, journal } = fixture(t, hold, '10/' + scenario + '-' + topology);
  pending(path, journal);
  const [miner, sender] = rows.slice(-2);
  const first = { ...miner, event: 'recheck-relay', samePeer: true, retrySuppressed: !hold };
  delete first.delivery;
  const beforeKill = rows.slice(0, -2);
  if (!hold) beforeKill.push({ ...first, event: 'recheck-late' });
  return { path, journal, beforeKill, reads: [first, miner, sender] };
}

for (const scenario of ['single', 'double', 'control']) {
  test('fresh inspection after interrupting the miner read in ' + scenario + ' trials', async t => {
    const hold = scenario === 'control';
    const result = hold ? 'unknown' : 'received';
    for (const topology of ['proc', 'vm']) {
      const { path, journal, beforeKill, reads } = inspection(t, scenario, topology);
      const child = spawn('python3', [...worker, hold ? 'hold' : 'watch', path], { cwd, timeout: 5000 });
      const closed = once(child, 'close');
      const lines = createInterface({ input: child.stdout });
      const requests = [];
      for await (const value of lines) {
        requests.push(JSON.parse(value));
        if (requests.length === beforeKill.length) {
          child.kill('SIGKILL');
          break;
        }
        child.stdin.write(line(beforeKill[requests.length - 1]));
      }
      assert.deepEqual(await closed, [null, 'SIGKILL']);
      expectReadOnlyRecovery(requests, beforeKill);
      assert.equal(readFileSync(path, 'utf8'), journal('unknown'));

      const { ok, messages } = run('inspect', path, reads);
      assert.ok(ok);
      assert.deepEqual(messages.pop(), { result });
      expectReadOnlyRecovery(messages, reads, 'recheck-relay');
      assert.equal(readFileSync(path, 'utf8'), journal(result));
      const { txid, signedDigest } = reads.at(-1);
      assert.deepEqual(run('begin', path, [{ txid, signedDigest }]), { ok: false, messages: [] });
      if (!hold) assert.deepEqual(run('inspect', path, reads), { ok: false, messages: [] });
    }
  });
}

test('a late answer cannot settle the interrupted watch or replace the new miner read', t => {
  const { path, journal, beforeKill, reads } = inspection(t, 'single');
  const watched = run('watch', path, [...beforeKill, ...reads]);
  assert.equal(watched.ok, false);
  expectReadOnlyRecovery(watched.messages, beforeKill);
  const inspected = run('inspect', path, [beforeKill.at(-1), ...reads]);
  assert.equal(inspected.ok, false);
  expectReadOnlyRecovery(inspected.messages, reads.slice(0, 1), 'recheck-relay');
  assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
});

test('neither inspection nor the interruptible watch can start from a missing or damaged journal', t => {
  const { path, rows, journal } = fixture(t);
  const deny = () => {
    for (const mode of ['inspect', 'watch']) {
      assert.deepEqual(run(mode, path, rows), { ok: false, messages: [] });
    }
  };
  deny();
  for (const data of [journal('unknown').slice(0, -1), journal('received'), journal('unknown') + '{}']) {
    writeFileSync(path, data, { mode: 0o600 });
    deny();
    assert.equal(readFileSync(path, 'utf8'), data);
  }
});

test('inspection requires a complete, consistent exchange even after a fresh miner answer', t => {
  for (const scenario of ['double', 'control']) {
    const { path, journal, reads } = inspection(t, scenario);
    for (let count = 0; count < reads.length; count++) {
      const { ok, messages } = run('inspect', path, reads.slice(0, count));
      assert.equal(ok, false);
      expectReadOnlyRecovery(messages, reads.slice(0, count + 1), 'recheck-relay');
      assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
    }
  }
});

for (const [scenario, changes] of [
  ['single', [
    { pending: true, sequence: 1, txid: null, signedDigest: '0'.repeat(64), txReceivedBytes: 0,
      txSentBytes: 5428, retrySuppressed: false, samePeer: false, id: 'C', extra: 1 },
    { tip: '0'.repeat(64), boot: 'different', txid: '1'.repeat(64), txReceivedBytes: 10856 },
    { walletLocked: false, sendCalls: true, signedDigest: null, txSentBytes: 0 },
  ]],
  ['control', [
    { pending: false, sequence: true, txid: '2'.repeat(64), signedDigest: '0'.repeat(64),
      txReceivedBytes: 5428, retrySuppressed: true, samePeer: 1, delivery: 'unknown' },
    { pending: 1, networkactive: false, chainwork: '3'.repeat(64) },
    { sendCalls: 2, pending: 0, txid: null, txSentBytes: 5428 },
  ]],
]) {
  test('inspection stops on contradictory ' + scenario + ' observations before the next request', t => {
    const { path, journal, reads } = inspection(t, scenario, 'vm');
    for (const [index, mutations] of changes.entries()) {
      for (const [field, value] of Object.entries(mutations)) {
        const altered = structuredClone(reads);
        altered[index][field] = value;
        const { ok, messages } = run('inspect', path, altered);
        assert.equal(ok, false, field);
        expectReadOnlyRecovery(messages, reads.slice(0, index + 1), 'recheck-relay');
        assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
      }
    }
  });
}

for (const [event, changes] of [
  ['receipt-pending', { pending: false, samePeer: 1, txReceivedBytes: 5428 }],
  ['resume-return', { signedDigest: '0'.repeat(64), sendCalls: true, outboundPaused: true }],
  ['relay-received', { id: 'C', event: 'relay-sent', txid: '0'.repeat(64), signedDigest: 'f'.repeat(64),
    sequence: 1, tip: '1'.repeat(64), txReceivedBytes: 0, walletCount: 1, networkactive: 1, extra: true }],
  ['relay-sent', { txSentBytes: 10856, replyWithheld: false, sendCalls: 2, walletLocked: false }],
  ['observe-replacement', { elapsedMs: 14999, automatic: true, peerChanged: false }],
  ['hold-return', { sendCalls: 2, txSentBytes: 5428, delivery: 'received' }],
]) {
  test(`recovery stops on contradictory ${event} evidence`, t => {
    const hold = ['observe-replacement', 'hold-return'].includes(event);
    const { path, rows, journal } = fixture(t, hold);
    pending(path, journal);
    const index = rows.findIndex(row => row.event === event);
    for (const [field, value] of Object.entries(changes)) {
      const altered = structuredClone(rows);
      altered[index][field] = value;
      const { ok, messages } = run(hold ? 'hold' : 'recover', path, altered);
      assert.equal(ok, false, field);
      expectReadOnlyRecovery(messages, rows.slice(0, index + 1));
      assert.equal(readFileSync(path, 'utf8'), journal('unknown'));
    }
  });
}
