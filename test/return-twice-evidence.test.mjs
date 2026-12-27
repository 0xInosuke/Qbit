import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyTwice, verifyTwiceTrials } from '../lab/verify-return-twice.mjs';

function read(name, version = 'v0.12-dev.2') {
  return JSON.parse(readFileSync(new URL(`../evidence/${version}/${name}.json`, import.meta.url)));
}

function trials(check) {
  for (const topology of ['proc', 'vm']) {
    const vm = topology === 'vm';
    for (const mode of ['pending', 'confirmed']) {
      const name = `${mode}-${topology}`;
      const original = read(name);
      verifyTwice(original, vm, mode);

      function reject(change) {
        const run = structuredClone(original);
        const row = (event, id = 'C') => {
          const matches = run.events.filter(e => e.event === event && e.id === id);
          assert.equal(matches.length, 1, `${name} expected one ${id} ${event}`);
          return matches[0];
        };
        change(row, run);
        assert.notDeepEqual(run, original);
        assert.throws(() => verifyTwice(run, vm, mode), assert.AssertionError, `${name} ${change}`);
      }

      check({ original, vm, mode, reject });
    }
  }
}

test('C crashes again with the recovered transaction still isolated and reserved', () => {
  trials(({ reject, vm }) => {
    reject(row => row('crash-again').sequence = row('cold').sequence);
    reject(row => row('crash-again').signal = 'SIGTERM');
    reject(row => row('crash-again').lastTip = row('first-confirmed').tip);
    reject(row => row('crash-again').signedDigest = row('recovered').credit.signedDigest);
    reject(row => row('crash-again').txid = row('recovered').credit.txid);
    reject(row => row('crash-again').noDump = false);
    reject(row => delete row('crash-again').cookieCleared);
    reject(row => row('still-down', 'B').connections = 2);
    if (vm) reject(row => row('still-down', 'B').channels = [row('ready').ip]);
    for (const event of ['crash-again', 'cold-again', 'recovered-again']) {
      reject(row => row(event).forwarded = 1);
      reject(row => row(event).networkactive = true);
      reject(row => row(event).connections = 1);
      if (vm) reject(row => row(event).boot = row('ready', 'A').boot);
    }
  });
});

test('each new daemon starts empty and loading the locked wallet inserts the return once', () => {
  trials(({ reject }) => {
    // A plausible increment alone cannot prove that either pool was fresh.
    reject(row => {
      row('cold').sequence++;
      row('recovered').sequence++;
      row('crash-again').sequence++;
    });
    reject(row => {
      row('cold-again').sequence++;
      row('recovered-again').sequence++;
    });
    reject(row => row('cold-again').pending = 1);
    reject(row => row('cold-again').walletCount = 1);
    reject(row => row('cold-again').inputUnspent = false);
    reject(row => row('cold-again').outputsAbsent = false);
    reject(row => row('cold-again').utxoHash = row('first-confirmed').utxoHash);
    reject(row => row('recovered-again').sequence++);
    reject(row => row('recovered-again').walletLocked = false);
    reject(row => row('recovered-again').available = true);
    reject(row => row('recovered-again').txReceivedBytes = 5428);
    reject(row => row('recovered-again').spend.signedDigest = row('recovered').credit.signedDigest);
    reject(row => row('recovered-again').wallet.pendingSats -= row('recovered').spend.feeSats);
  });
});

test('the restored wallet reports one debit, one fee and the same change through confirmation', () => {
  trials(({ reject }) => {
    for (const event of ['recovered-again', 'reconfirmed']) {
      reject(row => delete row(event).accounting);
      reject(row => row(event).accounting.txid = row(event).credit.txid);
      reject(row => row(event).accounting.sends++);
      reject(row => row(event).accounting.debitSats *= 2);
      reject(row => row(event).accounting.feeSats *= 2);
      reject(row => row(event).accounting.changeSats--);
      reject(row => row(event).accounting.confirmations++);
      reject(row => row(event).accounting.blockHash = row('first-confirmed').tip);
    }
    reject(row => {
      const { payments } = row('reconfirmed', 'A').wallet.receive;
      payments.push(payments[0]);
    });
    reject(row => row('reconfirmed', 'B').index.changeAccount.txCount++);
    reject(row => row('reconfirmed').wallet.spendableSats -= row('reconfirmed').spend.feeSats);
  });
});

test('the second outage and block 105 occur in the required order before settlement', () => {
  trials(({ original, mode, vm, reject }) => {
    const confirmed = mode === 'confirmed';
    const rejoin = confirmed ? 'rejoin 105' : 'rejoin 104';
    assert.throws(() => verifyTwice(original, vm, confirmed ? 'pending' : 'confirmed'), assert.AssertionError);
    for (const phase of [['crash-again'], ['still-down', 'B'], ['cold-again'], ['recovered-again']]) {
      reject((row, run) => run.events.splice(run.events.indexOf(row(...phase)), 1));
    }
    reject((row, run) => run.events.splice(run.events.indexOf(row('crash-again')), 0, row(rejoin)));
    reject((row, run) => {
      const index = run.events.indexOf(row('remine', 'B'));
      const mined = run.events.splice(index, confirmed ? 2 : 1);
      run.events.splice(run.events.indexOf(row(confirmed ? 'cold' : rejoin)), 0, ...mined);
    });
    reject(row => row(rejoin).blockBytes = confirmed ? 0 : 1);
    reject(row => row('remine', 'B').connections = confirmed ? 2 : 1);
  });
});

test('archived or mixed drivers cannot attest a new two-crash trial', () => {
  trials(({ vm, reject }) => {
    const old = read(vm ? 'pending-vm' : 'pending-proc', 'v0.11-dev.25').source_sha256;
    reject((_, run) => run.source_sha256 = old);
    for (const path of ['lab/spend.py', 'lab/spend-guest.mjs']) {
      reject((_, run) => run.source_sha256[path] = old[path]);
    }
    reject((_, run) => delete run.source_sha256['lab/return-gate.mjs']);
  });
});

test('both two-crash schedules require fresh single-crash controls and independent guest boots', () => {
  const names = new Set();
  const ids = verifyTwiceTrials(name => {
    assert.ok(!names.has(name));
    names.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(names.size, 6);
  for (const topology of ['proc', 'vm']) {
    for (const mode of ['single', 'pending', 'confirmed']) assert.ok(names.has(`${mode}-${topology}-restored`));
  }
  assert.deepEqual(ids, verifyArchive());
  const replace = (name, report) => verifyTwiceTrials(key => key === name ? report : read(key));
  assert.throws(() => replace('single-proc', read('pending-proc', 'v0.11-dev.25')), assert.AssertionError);
  assert.throws(() => replace('pending-proc', read('single-proc')), assert.AssertionError);
  const copy = read('confirmed-vm');
  const reused = read('single-vm').events.find(e => e.id === 'C').boot;
  for (const event of copy.events) if (event.id === 'C') event.boot = reused;
  verifyTwice(copy, true, 'confirmed');
  assert.throws(() => replace('confirmed-vm', copy), assert.AssertionError);
});
