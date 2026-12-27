import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyController, verifyControllerTrials } from '../lab/verify-return-controller.mjs';

const modes = ['single', 'double', 'control'];

function read(name, version = 10) {
  return JSON.parse(readFileSync(new URL(`../evidence/v0.12-dev.${version}/${name}.json`, import.meta.url)));
}

function event(run, name, id) {
  const matches = run.events.filter(row => row.event === name && (!id || row.id === id));
  assert.equal(matches.length, 1, name);
  return matches[0];
}

// Always pass the untouched record before testing one mutation at a time.
function trials(check, scenarios = modes) {
  for (const topology of ['proc', 'vm']) {
    for (const mode of scenarios) {
      const vm = topology === 'vm';
      const original = read(mode + '-' + topology);
      verifyController(original, vm, mode);
      function reject(change) {
        const run = structuredClone(original);
        change(run.controller, (name, id) => event(run, name, id), run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyController(run, vm, mode), assert.AssertionError, String(change));
      }
      check({ reject, vm, mode, original });
    }
  }
}

test('the controller records only the unknown payment before the interrupted submission', () => {
  trials(({ reject }) => {
    reject(c => c.before.state = 'received');
    reject(c => c.before.version = '1');
    reject(c => c.before.payload = 'unexpected');
    reject((c, get) => c.before.txid = get('recovered').credit.txid);
    reject((c, get) => c.before.signedDigest = get('recovered').credit.signedDigest);
    reject(c => c.beforeSha256 = '0'.repeat(64));
    reject(c => c.afterSha256 = '0'.repeat(64));
    reject(c => c.permissions = '0644');
    reject(c => c.signal = 'SIGTERM');
    reject(c => c.checkpoint = 'before-send');
    reject((_, get) => get('retry-without-reply').replyWithheld = false);
    reject((_, get) => get('retry-without-reply').sendCalls++);
  });
});

test('the fresh controller starts with an empty miner read and has no second send', () => {
  trials(({ reject }) => {
    reject(c => c.recoveryExit = 1);
    reject(c => c.recoveryCommands.shift());
    reject(c => c.recoveryCommands.reverse());
    reject(c => c.recoveryCommands.splice(1, 0, 'C.retry-without-reply'));
    reject((_, get) => get('receipt-pending').sequence++);
    reject((_, get) => get('receipt-pending').delivery = 'received');
    reject((c, get, run) => {
      const again = { ...get('retry-without-reply'), sendCalls: 2 };
      c.recoveryCommands.push('C.retry-without-reply');
      run.events.splice(run.events.indexOf(get('receipt-pending')) + 1, 0, again);
    });
  });
});

test('only B can establish receipt of the original signed bytes before reconfirmation', () => {
  trials(({ reject }) => {
    reject((c, get, run) => {
      run.events.splice(run.events.indexOf(get('relay-received')), 1);
      c.recoveryCommands.splice(c.recoveryCommands.indexOf('B.relay-received'), 1);
    });
    reject((_, get) => get('relay-received').id = 'C');
    reject((_, get) => get('relay-received').signedDigest = get('recovered').credit.signedDigest);
    reject((_, get) => get('relay-received').txReceivedBytes *= 2);
    reject((_, get) => get('relay-sent').sendCalls++);
    reject((_, get) => get('reconfirmed', 'B').index.returned.confirmations++);
    reject(c => c.afterSha256 = c.beforeSha256);
    reject(c => c.result = 'unknown');
  }, ['single', 'double']);
});

test('a discarded send stays unknown after the replacement link remains empty', () => {
  trials(({ reject, original }) => {
    assert.equal(original.controller.beforeSha256, original.controller.afterSha256);
    reject(c => c.result = 'received');
    reject((_, get) => get('drop-return').discarded = false);
    reject((_, get) => get('observe-replacement').elapsedMs = 14_999);
    reject((_, get) => get('recheck-replacement').txReceivedBytes = 5428);
    reject((_, get) => get('hold-return').sendCalls++);
    reject((_, get) => get('halt', 'B').height = 105);
  }, ['control']);
});

test('controller evidence is bound to both scripts, topology and the exact trial', () => {
  trials(({ reject, original, mode, vm }) => {
    for (const path of ['lab/payment_controller.py', 'lab/controller_trial.py']) {
      reject(c => c.source_sha256[path] = '0'.repeat(64));
    }
    reject((_, __, run) => delete run.controller);
    reject((_, __, run) => run.controller = read(mode + (vm ? '-proc' : '-vm')).controller);
    assert.throws(() => verifyController(original, !vm, mode), assert.AssertionError);
    for (const other of [...modes, 'unknown']) {
      if (other !== mode) assert.throws(() => verifyController(original, vm, other), assert.AssertionError);
    }
  });
});

test('the controller trials use fresh identities across both topologies and earlier archives', () => {
  const ids = verifyControllerTrials(name => read(name.replace(/-restored$/, '')), '-restored');
  assert.deepEqual(ids, verifyArchive());
  const trial = read('double-vm');
  const identity = run => event(run, 'recovered').credit.signedDigest;
  for (const donor of [read('single-proc'), read('single-vm', 9), read('single-proc-arrival', 9), read('control-proc', 7)]) {
    const reused = JSON.parse(JSON.stringify(trial).replaceAll(identity(trial), identity(donor)));
    verifyController(reused, true, 'double');
    const load = name => name === 'double-vm' ? reused : read(name);
    assert.throws(() => verifyControllerTrials(load), /independent/);
  }
});
