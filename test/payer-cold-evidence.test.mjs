import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyColdTrials } from '../lab/verify-payer-cold.mjs';
import { verifyColdReorg, verifyRebootReorg } from '../lab/verify-payer-reorg.mjs';

function read(name, revision = 20) {
  const url = new URL('../evidence/v0.11-dev.' + revision + '/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(url));
}

function eachCold(check) {
  for (const mode of ['proc', 'vm']) {
    const vm = mode === 'vm';
    const original = read('cold-' + mode);
    const verify = report => verifyColdReorg(report, vm, 'cold');
    verify(original);
    function reject(mutate) {
      const run = structuredClone(original);
      const rows = run.events;
      const find = (id, event) => rows.findLast(row => row.id === id && row.event === event);
      mutate({
        run, rows, find, first: rows[1], disk: find('A', 'ready'),
        pending: find('A', 'resync-pending'), paid: find('A', 'audit 104'),
      });
      assert.throws(() => verify(run), String(mutate));
    }
    check({ mode, vm, original, reject });
  }
}

test('the first payer exits and the new payer proves its old disk before reconnecting', () => {
  eachCold(({ vm, reject }) => {
    for (const event of ['exit-barrier', 'guest-exit', 'resync-pending']) {
      reject(({ run, rows }) => run.events = rows.filter(row => row.event !== event));
    }
    reject(({ run }) => run.sameStorage = false);
    reject(({ run }) => run.freshProcess = false);
    reject(({ disk }) => disk.networkactive = true);
    reject(({ disk }) => disk.walletsBeforeLoad++);
    reject(({ disk }) => disk.noDump = false);
    reject(({ disk }) => disk.balance.locked = false);
    reject(({ disk, pending }) => disk.utxoHash = pending.utxoHash);
    if (vm) {
      reject(({ disk }) => disk.offline = false);
      reject(({ first, disk, rows }) => {
        const boot = disk.boot;
        for (const row of rows) if (row.boot === boot) row.boot = first.boot;
      });
      reject(({ first, paid }) => paid.boot = first.boot);
      reject(({ pending }) => pending.channels = ['10.17.17.3']);
    } else {
      reject(({ first, disk }) => disk.endpoint = first.endpoint);
    }
  });
});

test('the new pool records exactly one insertion and one removal before shutdown', () => {
  eachCold(({ reject }) => {
    reject(({ pending }) => pending.pending++);
    reject(({ pending }) => pending.sequenceBefore = 0);
    reject(({ pending }) => pending.sequenceBefore++);
    reject(({ pending, paid }) => { pending.sequence++; paid.sequence++; });
    reject(({ pending, paid }) => paid.sequence = pending.sequence);
    reject(({ paid }) => paid.pending = 1);
    for (const start of [0, 1.5, Number.MAX_SAFE_INTEGER - 1]) {
      reject(({ pending, paid }) => {
        pending.sequenceBefore = start;
        pending.sequence = start + 1;
        paid.sequence = start + 2;
      });
    }
  });
});

test('the pending debit must come from the original branch and match both peer audits', () => {
  eachCold(({ reject }) => {
    for (const field of ['txid', 'input', 'signedDigest']) {
      reject(({ pending, paid }) => pending[field] = paid[field] = '0'.repeat(64));
    }
    reject(({ pending }) => pending.commonAncestor = pending.previousTip);
    reject(({ pending }) => pending.oldDepth = 1);
    reject(({ pending }) => pending.blockBytes = 0);
    reject(({ pending }) => pending.txReceivedBytes++);
    reject(({ paid }) => paid.txSentBytes++);
    reject(({ pending, paid }) => paid.parent = pending.previousTip);
    reject(({ pending, paid }) => paid.index.replacement = pending.previousTip);
    reject(({ find }) => find('B', 'audit 103').oldInputOnChain = false);
    reject(({ find }) => find('C', 'audit 103').creditedOnChain = true);
    reject(({ find }) => find('B', 'confirm').connections--);
    reject(({ find, pending }) => find('B', 'audit 104').utxoHash = pending.utxoHash);
    reject(({ find }) => find('C', 'audit 104').wallet.spendableSats *= 2);
    reject(({ rows, pending }) => {
      // Even a correct observation made after mining misses the required checkpoint.
      rows.splice(rows.indexOf(pending), 1);
      rows.splice(rows.findLastIndex(row => row.event === 'confirm') + 1, 0, pending);
    });
  });
});

test('locked change and the recipient credit follow the same rollback and confirmation', () => {
  eachCold(({ reject }) => {
    reject(({ disk }) => disk.index.readBlocks--);
    reject(({ pending }) => pending.index.readBlocks++);
    reject(({ paid }) => paid.index.readBlocks++);
    reject(({ pending }) => pending.walletConfirmations++);
    reject(({ pending }) => pending.walletBlock = pending.previousTip);
    reject(({ pending }) => pending.loadedAfterSync = true);
    reject(({ pending }) => pending.balance.spendableSats = pending.balance.pendingSats);
    reject(({ pending }) => pending.balance.pendingSats--);
    reject(({ pending }) => pending.index.blockHash = pending.previousTip);
    reject(({ pending }) => pending.index.recipient.pendingSats--);
    reject(({ pending }) => pending.index.change.txCount++);
    reject(({ paid }) => paid.balance.pendingSats++);
    reject(({ paid }) => paid.balance.spendableSats--);
    reject(({ paid }) => paid.index.change.balanceSats--);
    reject(({ paid }) => paid.index.recipient.txCount++);
    reject(({ paid }) => paid.index.feeSats *= 2);
  });
});

test('fresh trials cannot reuse a dev.19 controller, guest or reboot report', () => {
  eachCold(({ mode, vm, original, reject }) => {
    const previous = read('reboot-' + mode, 19);
    verifyRebootReorg(previous, vm, 'reboot');
    assert.throws(() => verifyColdReorg(previous, vm, 'reboot'));
    assert.throws(() => verifyRebootReorg(original, vm, 'cold'));
    for (const file of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs', 'lab/payer_reboot.py']) {
      reject(({ run }) => run.source_sha256[file] = previous.source_sha256[file]);
    }
    reject(({ run }) => delete run.source_sha256['lab/payer-reboot-guest.mjs']);
  });
});

test('both restart controls and all disconnected reports are required in each replay', () => {
  const seen = new Set();
  const ids = verifyColdTrials(name => {
    assert.ok(!seen.has(name));
    seen.add(name);
    return read(name.replace(/-restored$/, ''));
  }, '-restored');
  assert.deepEqual(ids, verifyArchive());
  assert.equal(seen.size, 22);
  for (const mode of ['proc', 'vm']) {
    for (const scenario of ['pending', 'reboot', 'cold']) {
      const target = scenario + '-' + mode;
      assert.ok(seen.has(target + '-restored'));
      const other = (scenario === 'cold' ? 'pending' : 'cold') + '-' + mode;
      assert.throws(() => verifyColdTrials(name => read(name === target ? other : name)));
    }
  }
  const reused = read('reboot-vm').events.findLast(row => row.id === 'A').boot;
  assert.throws(() => verifyColdTrials(name => {
    const report = read(name);
    if (name === 'cold-vm') {
      const boot = report.events.findLast(row => row.id === 'A').boot;
      for (const row of report.events) if (row.boot === boot) row.boot = reused;
    }
    return report;
  }), /independent cold return/);
});
