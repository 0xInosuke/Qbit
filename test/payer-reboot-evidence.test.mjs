import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyRebootTrials } from '../lab/verify-payer-reboot.mjs';
import { verifyRebootReorg, verifyExitReorg } from '../lab/verify-payer-reorg.mjs';

function read(name, revision = 19) {
  const file = new URL('../evidence/v0.11-dev.' + revision + '/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(file));
}

function eachReboot(check) {
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const original = read('reboot-' + mode);
    const verify = report => verifyRebootReorg(report, vm, 'reboot');
    verify(original);
    function reject(mutate) {
      const run = structuredClone(original);
      const payer = run.events.filter(row => row.id === 'A');
      const first = payer[0];
      const cold = payer.findLast(row => row.event === 'ready');
      const synced = payer.find(row => row.event === 'resync');
      mutate({ run, first, cold, synced, halt: payer.at(-1) });
      assert.throws(() => verify(run), String(mutate));
    }
    check({ mode, vm, original, reject });
  }
}

test('same-disk reboots require distinct runtime identities on both topologies', () => {
  eachReboot(({ vm, reject }) => {
    reject(({ run }) => run.sameStorage = false);
    reject(({ run }) => delete run.freshProcess);
    reject(({ cold }) => cold.node += '1');
    reject(({ cold }) => cold.kernel += '-other');
    reject(({ cold }) => cold.core++);
    if (vm) {
      reject(({ first, cold, synced, halt }) => cold.boot = synced.boot = halt.boot = first.boot);
      reject(({ first, synced }) => synced.boot = first.boot);
      reject(({ first, halt }) => halt.boot = first.boot);
      reject(({ cold }) => cold.peers.reverse());
    } else {
      reject(({ first, cold }) => cold.endpoint = first.endpoint);
      reject(({ cold }) => cold.endpoint = 65536);
    }
  });
});

test('a reboot requires a real exit and settlement while the payer is absent', () => {
  eachReboot(({ reject }) => {
    for (const event of ['exit-barrier', 'guest-exit', 'resync']) {
      reject(({ run }) => run.events = run.events.filter(row => row.event !== event));
    }
    reject(({ run }) => run.events.findLast(row => row.event === 'confirm').connections++);
    reject(({ run, cold }) => {
      run.events.splice(run.events.indexOf(cold), 1);
      run.events.splice(run.events.findLastIndex(row => row.event === 'confirm'), 0, cold);
    });
    reject(({ run }) => run.events.find(row => row.event === 'guest-exit').status = 1);
    reject(({ run }) => run.events.find(row => row.event === 'exit-barrier').noDump = false);
    reject(({ halt }) => halt.daemonStopped = false);
  });
});

test('the fresh isolated payer proves its old ledger, locked debit and cold explorer cache', () => {
  eachReboot(({ vm, reject }) => {
    reject(({ cold }) => cold.networkactive = true);
    reject(({ cold }) => cold.connections++);
    if (vm) {
      reject(({ cold }) => cold.offline = false);
      reject(({ cold }) => cold.channels = [cold.peers[0]]);
    }
    reject(({ cold }) => cold.walletsBeforeLoad = 1);
    reject(({ cold }) => cold.noDump = false);
    reject(({ cold }) => cold.index.readBlocks = 1);
    reject(({ cold }) => cold.balance.locked = false);
    for (const key of ['tip', 'utxoHash', 'walletBlock']) {
      reject(({ cold, synced }) => cold[key] = synced[key]);
    }
  });
});

test('resync requires the same transaction and exactly one payment on the replacement branch', () => {
  eachReboot(({ vm, reject }) => {
    for (const key of ['txid', 'signedDigest', 'input']) {
      reject(({ cold, synced }) => cold[key] = synced[key] = '0'.repeat(64));
    }
    reject(({ synced }) => synced.blockBytes = 0);
    reject(({ synced }) => synced.txSentBytes++);
    reject(({ synced }) => synced.txReceivedBytes++);
    reject(({ synced }) => synced.parent = synced.commonAncestor);
    reject(({ synced }) => synced.commonAncestor = synced.previousTip);
    reject(({ synced }) => synced.oldDepth = 1);
    reject(({ synced }) => synced.index.replacement = synced.replacedBy = synced.previousTip);
    reject(({ synced }) => synced.index.readBlocks = 105);
    reject(({ synced }) => synced.index.recipient.txCount++);
    reject(({ synced }) => synced.index.change.balanceSats--);
    reject(({ synced }) => synced.balance.spendableSats--);
    reject(({ synced }) => synced.loadedAfterSync = true);
    if (vm) reject(({ synced }) => synced.channels = ['10.17.17.3']);
  });
});

test('both surviving nodes must repeat their audits after the payer rejoins', () => {
  eachReboot(({ reject }) => {
    for (const id of ['B', 'C']) {
      const last = run => run.events.findLast(row => row.id === id && row.event === 'audit 104');
      reject(({ run }) => run.events.splice(run.events.indexOf(last(run)), 1));
      reject(({ run, cold }) => last(run).utxoHash = cold.utxoHash);
      reject(({ run }) => last(run).connections--);
    }
    reject(({ run }) => run.events.findLast(row => row.wallet).wallet.spendableSats *= 2);
  });
});

test('controller, guest and reboot-specific digests bind each trial to its own release', () => {
  eachReboot(({ vm, mode, original, reject }) => {
    const previous = read('exit-' + mode, 18);
    verifyExitReorg(previous, vm, 'exit');
    assert.throws(() => verifyRebootReorg(previous, vm, 'exit'));
    assert.throws(() => verifyExitReorg(original, vm, 'reboot'));
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      reject(({ run }) => run.source_sha256[path] = previous.source_sha256[path]);
    }
    for (const path of ['lab/payer_reboot.py', 'lab/payer_exit.py', 'lab/payer-reboot-guest.mjs']) {
      reject(({ run }) => delete run.source_sha256[path]);
      reject(({ run }) => run.source_sha256[path] = '0'.repeat(64));
    }
    const probe = 'lab/payer-exit-guest.mjs';
    reject(({ run }) => run.source_sha256[probe] = previous.source_sha256[probe]);
  });
});

test('reboot, exit and late return controls are independent across fresh and archived trials', () => {
  const seen = new Set();
  const ids = verifyRebootTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.deepEqual(ids, verifyArchive());
  assert.equal(seen.size, 22);
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['exit', 'late', 'reboot']) assert.ok(seen.has(scenario + '-' + mode + '-restored'));
    for (const other of ['exit', 'late']) {
      assert.throws(() => verifyRebootTrials(name => read(name === 'reboot-' + mode ? other + '-' + mode : name)));
    }
  }
  // Neither the departed nor the newly booted payer may reuse another trial's guest identity.
  const reused = read('exit-vm').events.find(row => row.id === 'A').boot;
  for (const restored of [false, true]) {
    assert.throws(() => verifyRebootTrials(name => {
      const run = read(name);
      if (name === 'reboot-vm') {
        const a = run.events.filter(row => row.id === 'A' && row.event === 'ready');
        const target = a[Number(restored)].boot;
        for (const row of run.events) if (row.boot === target) row.boot = reused;
      }
      return run;
    }), /independent reboot and control trials/);
  }
});
