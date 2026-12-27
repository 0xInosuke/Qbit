import assert from 'node:assert/strict';
import test from 'node:test';
import { reorgFailure, runRecovery } from '../lab/reorg-recovery.mjs';

const resume = [
  'preflight', 'startup', 'download', 'connection', 'pool', 'branch', 'wallet-load', 'accounting',
];
const coldStart = ['preflight', 'startup', 'isolation', 'pool', 'inputs', 'ledger'];
const marker = 'synthetic-private-reply-47';

function fault(code) {
  const error = new Error(marker, { cause: new Error(marker) });
  error.stack = 'Error: ' + marker + '\n    at local (/private/' + marker + '/native-guest.mjs:31:2)';
  return Object.assign(error, { code, phase: 'ledger', diagnostic: { phase: 'ledger', kind: marker } });
}

function checkRedaction(error) {
  assert.ok(error instanceof Error);
  assert.equal(error.cause, undefined);
  for (const value of [error.message, error.stack, JSON.stringify(error), JSON.stringify(reorgFailure(error))]) {
    assert.ok(!value.includes(marker));
  }
}

test('a fresh recovery trace records each completed step and indexes the merged state last', async () => {
  for (const phases of [resume, coldStart]) {
    const calls = [];
    const action = async step => {
      for (const phase of phases) {
        const value = await step(phase, async () => {
          calls.push(phase);
          return phase;
        });
        assert.equal(value, phase);
      }
      return { verified: true, height: 102 };
    };
    const status = async () => {
      calls.push('status');
      return { height: 103, pending: 1 };
    };
    const state = { verified: true, height: 103, pending: 1 };
    const index = { height: 103, balanceSats: 0 };
    const observe = async current => {
      calls.push('index');
      assert.deepEqual(current, state);
      return index;
    };
    const result = await runRecovery(action, status, observe);
    const recovery = [...phases, 'status', 'index'];
    assert.deepEqual(calls, recovery);
    assert.deepEqual(result, { ...state, index, recovery });
  }
});

for (const phase of new Set([...resume, ...coldStart, 'status', 'index'])) {
  test('reorg recovery stops at ' + phase + ' and discards the original error', async () => {
    const phases = coldStart.includes(phase) ? coldStart : resume;
    const calls = [];
    const visit = name => {
      calls.push(name);
      if (name === phase) throw fault(-28);
      return {};
    };
    const action = async step => {
      for (const name of phases) await step(name, async () => visit(name));
      return {};
    };
    await assert.rejects(runRecovery(action, () => visit('status'), () => visit('index')), error => {
      checkRedaction(error);
      assert.deepEqual(reorgFailure(error), { phase, kind: 'rpc-rejected' });
      return true;
    });
    const sequence = [...phases, 'status', 'index'];
    assert.deepEqual(calls, sequence.slice(0, sequence.indexOf(phase) + 1));
  });
}

test('an error outside a recovery step cannot supply a phase or a diagnostic', () => {
  assert.deepEqual(reorgFailure(fault('ECONNRESET')), { kind: 'transport' });
  assert.deepEqual(reorgFailure(fault(marker)), { kind: 'unknown' });
  assert.deepEqual(reorgFailure(new Error('Timed out waiting for ' + marker)), { kind: 'timeout' });
});

test('an action cannot inject a phase name or run the final checks early', async () => {
  for (const phase of [marker, 'status', 'index', '__proto__', { toString: () => 'ledger' }]) {
    const calls = [];
    const record = () => calls.push('unexpected callback');
    await assert.rejects(runRecovery(step => step(phase, record), record, record), error => {
      checkRedaction(error);
      return true;
    });
    assert.deepEqual(calls, []);
  }
});
