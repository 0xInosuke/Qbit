import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyColdReorg, verifyCurrentReorg } from '../lab/verify-payer-reorg.mjs';
import { verifyArchive, verifyViewTrials } from '../lab/verify-payer-view.mjs';

function read(name, revision = 21) {
  const url = new URL('../evidence/v0.11-dev.' + revision + '/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(url));
}

function eachRestart(check) {
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['reboot', 'cold']) {
      const vm = mode === 'vm';
      const name = scenario + '-' + mode;
      const original = read(name);
      const verify = trial => verifyCurrentReorg(trial, vm, scenario);
      verify(original);
      function reject(mutate) {
        const trial = structuredClone(original);
        const find = (id, event) => trial.events.findLast(row => row.id === id && row.event === event);
        mutate({
          trial, find, disk: find('A', 'ready'), pending: find('A', 'resync-pending'),
          paid: find('A', scenario === 'cold' ? 'audit 104' : 'resync'),
        });
        assert.throws(() => verify(trial), String(mutate));
      }
      check({ reject, vm, scenario, name, original });
    }
  }
}

test('only the restarted payer has a wallet API snapshot and each observation is required', () => {
  eachRestart(({ reject, scenario }) => {
    reject(({ disk }) => delete disk.view);
    reject(({ paid }) => delete paid.view);
    reject(({ disk, find }) => find('A', 'audit 102').view = disk.view);
    reject(({ paid, find }) => find('C', 'audit 104').view = paid.view);
    if (scenario === 'cold') reject(({ pending }) => delete pending.view);
  });
});

test('the wallet API must observe the explorer tip, peer count and locked wallet', () => {
  eachRestart(({ reject }) => {
    reject(({ disk }) => disk.view.peers++);
    reject(({ disk, paid }) => disk.view.tip = paid.index.replacement);
    reject(({ paid }) => paid.view.height--);
    reject(({ paid }) => paid.view.walletLocked = null);
    reject(({ paid }) => paid.view.stale = true);
    reject(({ paid }) => paid.view.extra = 'unexpected');
    reject(({ paid }) => paid.index.stale = true);
  });
});

test('a failed wallet refresh can only report the immediately preceding tip of this session', () => {
  eachRestart(({ reject, scenario }) => {
    reject(({ disk }) => disk.view.fallbackHeight = 102);
    reject(({ disk }) => disk.view.fallbackTip = disk.tip);
    reject(({ paid }) => paid.view.fallbackHeight = null);
    reject(({ paid }) => paid.view.fallbackTip = paid.tip);
    if (scenario === 'cold') {
      reject(({ pending }) => pending.view.fallbackTip = pending.replacedBy);
      reject(({ disk, paid }) => {
        paid.view.fallbackHeight = disk.height;
        paid.view.fallbackTip = disk.tip;
      });
    }
  });
});

test('change cannot become a receipt or a second credit across the replacement branch', () => {
  eachRestart(({ reject, scenario }) => {
    reject(({ disk }) => disk.view.spendableSats--);
    reject(({ paid }) => paid.view.lockedSats++);
    reject(({ paid }) => paid.view.immatureSats++);
    reject(({ paid }) => paid.view.receipts.push({ txid: paid.txid, vout: 1, confirmations: 1 }));
    reject(({ paid }) => paid.view.pendingSats = paid.view.spendableSats);
    if (scenario === 'cold') {
      reject(({ pending }) => pending.view.pendingSats--);
      reject(({ pending }) => pending.view.spendableSats = pending.view.pendingSats);
      reject(({ pending, paid }) => pending.view = paid.view);
      reject(({ pending }) => {
        pending.view.pendingSats *= 2;
        pending.index.change.pendingSats *= 2;
        pending.balance.pendingSats *= 2;
      });
    }
  });
});

test('the original recipient and its credit agree with the explorer at each shared tip', () => {
  eachRestart(({ reject }) => {
    reject(({ find }) => find('C', 'audit 103').wallet.confirmations++);
    reject(({ find }) => find('C', 'audit 103').wallet.pendingSats--);
    reject(({ find, disk }) => find('C', 'audit 104').tip = disk.tip);
    reject(({ find, paid }) => {
      find('C', 'audit 104').wallet.spendableSats *= 2;
      paid.index.recipient.spendableSats *= 2;
    });
    reject(({ paid }) => paid.index.recipient.address = paid.index.change.address);
  });
});

test('wallet reports bind the controller, guest, API, reader and browser assets to this build', () => {
  eachRestart(({ original, name, scenario, vm, reject }) => {
    const previous = read(name, 20);
    verifyColdReorg(previous, vm, scenario);
    assert.throws(() => verifyCurrentReorg(previous, vm, scenario));
    assert.throws(() => verifyColdReorg(original, vm, scenario));
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      reject(({ trial }) => trial.source_sha256[path] = previous.source_sha256[path]);
    }
    for (const path of ['lab/payer-view.mjs', 'wallet/snapshot.mjs', 'wallet/server.mjs',
      'shared/rpc-transport.mjs', 'wallet/public/app.js']) {
      reject(({ trial }) => delete trial.source_sha256[path]);
    }
  });
});

test('wallet verification needs six fresh native trials and sixteen disconnected controls', () => {
  const seen = new Set();
  const ids = verifyViewTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.equal(seen.size, 22);
  assert.deepEqual(ids, verifyArchive());
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['pending', 'reboot', 'cold']) {
      const target = scenario + '-' + mode;
      assert.ok(seen.has(target + '-restored'));
      assert.throws(() => verifyViewTrials(name => read(name, name === target ? 20 : 21)));
    }
  }
});
