import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyStartupReport } from '../lab/check-startup.mjs';
import { observeStartup, startupFailure } from '../lab/startup-report.mjs';

// No daemon, wallet or network is needed. Each subprocess runs only Node.
const binary = process.execPath;
const marker = 'private-test-marker';
const childOptions = { stdio: 'ignore' };
const earlyExit = () => new Error('P2P daemon exited before readiness');

test('the saved startup check requires a failed bind trial and recovery on the same loopback port', () => {
  const file = new URL('../evidence/v0.12-dev.9/startup-check.json', import.meta.url);
  const report = JSON.parse(readFileSync(file));
  verifyStartupReport(report);
  for (const change of [
    r => { r.occupied.phase = 'prepare'; },
    r => { r.occupied.exitCode = 0; },
    r => { r.occupied.shutdownRequested = true; },
    r => { r.occupied.message = marker; },
    r => { r.released.samePort = false; },
    r => { r.released.connections++; },
    r => { r.released.shutdown = 1; },
    r => { r.source_sha256['lab/startup-report.mjs'] = '0'.repeat(64); },
    r => { r.daemonSHA256 = '0'.repeat(64); },
  ]) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => verifyStartupReport(copy), assert.AssertionError);
  }
});

const status = (phase, category, exitCode = null, shutdownRequested = false, signal = null) =>
  ({ startup: { phase, category, exitCode, signal, shutdownRequested } });

async function exitWith(code) {
  const child = spawn(binary, ['-e', `process.exit(${code})`, marker], childOptions);
  assert.deepEqual(await once(child, 'close'), [code, null]);
}

async function failureAfter(action, error, executable = binary) {
  await assert.rejects(observeStartup(executable, async () => {
    await action();
    throw error;
  }), actual => actual === error);
  return startupFailure(error);
}

test('successful startup and unrelated errors carry no diagnostic record', async () => {
  const handle = Object.freeze({ ready: true });
  assert.equal(await observeStartup(binary, async () => handle), handle);
  assert.deepEqual(startupFailure(earlyExit()), {});
  assert.deepEqual(startupFailure({ startup: marker }), {});
  assert.deepEqual(startupFailure(null), {});
});

test('launch failures preserve the original error and expose only fixed status fields', async () => {
  const error = Object.freeze(Object.assign(new Error(marker), { code: marker, path: marker }));
  const record = await failureAfter(() => exitWith(19), error);
  assert.deepEqual(record, status('unknown', 'other', 19));
  assert.ok(Object.isFrozen(record.startup));
  assert.deepEqual(await failureAfter(() => exitWith(1), earlyExit()), status('readiness', 'early-exit', 1));
});

test('a profile rejection and a missing executable identify distinct startup phases', async () => {
  const invalid = new Error('Invalid loopback profile');
  assert.deepEqual(await failureAfter(() => {}, invalid), status('prepare', 'invalid-profile', null, null));
  const absent = `/${marker}-${randomUUID()}`;
  await assert.rejects(observeStartup(absent, async () => {
    const child = spawn(absent, [], childOptions);
    await once(child, 'spawn');
  }), error => {
    assert.equal(error.code, 'ENOENT');
    assert.deepEqual(startupFailure(error), status('spawn', 'not-found'));
    return true;
  });
});

test('a cleanup signal after timeout is separate from an unrequested exit', async () => {
  const result = await failureAfter(async () => {
    const child = spawn(binary, ['-e', 'setTimeout(() => {}, 10000)'], childOptions);
    const closed = once(child, 'close');
    await once(child, 'spawn');
    assert.ok(child.kill('SIGTERM'));
    assert.deepEqual(await closed, [null, 'SIGTERM']);
  }, new Error('Timed out waiting for loopback P2P startup'));
  assert.deepEqual(result, status('readiness', 'timeout', null, true, 'SIGTERM'));
});

test('parallel startup observers attribute exits to their own launch of the same binary', async () => {
  const codes = [11, 12];
  const reports = await Promise.all(codes.map(code => failureAfter(async () => {
    await new Promise(resolve => setImmediate(resolve));
    await exitWith(code);
  }, earlyExit())));
  assert.deepEqual(reports, codes.map(code => status('readiness', 'early-exit', code)));
});

test('the observer never guesses which child failed when attribution is ambiguous', async () => {
  const wrong = await failureAfter(() => exitWith(13), earlyExit(), binary + '-another');
  assert.deepEqual(wrong, status('prepare', 'unobserved', null, null));
  const ambiguous = await failureAfter(async () => {
    await exitWith(14);
    await exitWith(15);
  }, earlyExit());
  assert.deepEqual(ambiguous, status('unknown', 'multiple-launches', null, null));
});

test('known readiness and profile messages use distinct public categories', async () => {
  for (const [message, phase, category] of [
    ['Unsafe RPC cookie', 'readiness', 'credential-check'],
    ['Local RPC unavailable', 'readiness', 'rpc-unavailable'],
    ['Unexpected RPC reply', 'readiness', 'rpc-response'],
    ['Local RPC refused getnetworkinfo', 'readiness', 'rpc-refused'],
    ['Local RPC refused getblockchaininfo', 'profile', 'rpc-refused'],
    ['Cannot identify isolated miner process', 'profile', 'child-mismatch'],
    ['Local RPC refused ' + marker, 'unknown', 'other'],
  ]) {
    const report = await failureAfter(() => exitWith(0), new Error(message));
    assert.deepEqual(report, status(phase, category, 0));
  }
});
