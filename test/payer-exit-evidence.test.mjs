import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyExitReorg, verifyTracedReorg } from '../lab/verify-payer-reorg.mjs';

const read = (scenario, vm, revision = 18) => {
  const name = scenario + (vm ? '-vm' : '-proc');
  return JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.' + revision + '/' + name + '.json', import.meta.url)));
};

function eachScenario(scenarios, check) {
  for (const scenario of scenarios) {
    for (const vm of [false, true]) {
      const original = read(scenario, vm);
      const ids = verifyExitReorg(original, vm, scenario);
      function reject(mutate) {
        const copy = structuredClone(original);
        const find = (id, event) => copy.events.find(row => row.id === id && row.event === event);
        mutate(copy, find);
        assert.throws(() => verifyExitReorg(copy, vm, scenario), String(mutate));
      }
      check({ scenario, vm, original, ids, reject });
    }
  }
}

test('guest exit and both single-stop return timings use independent histories and topologies', () => {
  const timings = ['pending', 'late', 'exit'];
  const all = [];
  eachScenario(timings, ({ scenario, vm, original, ids, reject }) => {
    all.push(...ids);
    assert.throws(() => verifyExitReorg(original, !vm, scenario));
    for (const other of timings) {
      if (scenario !== other) assert.throws(() => verifyExitReorg(original, vm, other));
    }
    reject(run => run.completed_utc = run.started_utc);
    if (vm) reject(run => run.all_guests_powered_off = false);
    else reject(run => run.clean_shutdown = false);
  });
  assert.equal(new Set(all).size, all.length);
});

test('a dev.18 recovery cannot substitute a previous controller or guest', () => {
  eachScenario(['pending', 'late'], ({ scenario, vm, original, reject }) => {
    const prior = read(scenario, false, 17);
    verifyTracedReorg(prior, false, scenario);
    assert.throws(() => verifyTracedReorg(original, vm, scenario));
    assert.throws(() => verifyExitReorg(prior, false, scenario));
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      reject(run => run.source_sha256[path] = prior.source_sha256[path]);
      const mixed = structuredClone(prior);
      mixed.source_sha256[path] = original.source_sha256[path];
      assert.throws(() => verifyTracedReorg(mixed, false, scenario));
    }
    reject(run => run.expected_failure = 'A resume-pending guest-exit');
    reject(run => run.source_sha256['lab/payer_exit.py'] = read('exit', vm).source_sha256['lab/payer_exit.py']);
  });
});

test('single-stop returns require in-order synchronization, wallet accounting and explorer agreement', () => {
  eachScenario(['pending', 'late'], ({ scenario, reject }) => {
    const command = scenario === 'pending' ? 'resume-pending' : 'resume';
    reject((_, find) => find('A', command).recovery.splice(4, 3, 'wallet-load', 'pool', 'branch'));
    reject((_, find) => find('A', command).blockBytes = 0);
    reject((_, find) => find('A', command).index.readBlocks++);
    reject((_, find) => find('A', command).loadedAfterSync = false);
    reject((_, find) => find('A', command).previousTip = find('A', command).replacedBy);
    const final = scenario === 'pending' ? 'audit 104' : command;
    reject((_, find) => find('A', final).balance.spendableSats--);
    reject((_, find) => find('A', final).utxoHash = find('A', 'crash').utxoHash);
    if (scenario === 'pending') reject((_, find) => find('A', command).sequenceAfterLoad++);
  });
});

test('the exit probe requires both probe sources and a matching request before the guest exits', () => {
  eachScenario(['exit'], ({ vm, reject }) => {
    for (const path of ['lab/payer_exit.py', 'lab/payer-exit-guest.mjs']) {
      reject(run => delete run.source_sha256[path]);
      reject(run => run.source_sha256[path] = '0'.repeat(64));
    }
    for (const event of ['exit-barrier', 'guest-exit']) {
      reject(run => run.events = run.events.filter(row => row.event !== event));
      reject((_, find) => find('A', event).command = 'resume');
      if (vm) reject((_, find) => find('A', event).boot = find('B', 'ready').boot);
    }
    reject((run, find) => {
      const marker = find('A', 'exit-barrier');
      run.events.splice(run.events.indexOf(marker), 2, find('A', 'guest-exit'), marker);
    });
    reject((_, find) => find('A', 'exit-barrier').cookieCleared = false);
    reject((_, find) => find('A', 'exit-barrier').noDump = false);
  });
});

test('the exit classification cannot hide a timeout or imply a successful return', () => {
  eachScenario(['exit'], ({ vm, reject }) => {
    reject(run => delete run.expected_failure);
    if (vm) {
      reject((_, find) => find('A', 'guest-exit').initError = true);
      reject((_, find) => find('A', 'guest-exit').poweredDown = false);
      reject((_, find) => delete find('A', 'guest-exit').initError);
    } else {
      reject((_, find) => find('A', 'guest-exit').poweredDown = true);
    }
    reject((_, find) => find('A', 'guest-exit').status = 1);
    reject((_, find) => find('A', 'guest-exit').phase = 'startup');
    reject((_, find) => find('A', 'guest-exit').recovery = ['preflight']);
    for (const kind of ['controller-timeout', 'guest-error isolation timeout']) {
      reject((run, find) => {
        run.expected_failure = 'A resume-pending ' + kind;
        find('A', 'guest-exit').diagnostic = run.expected_failure;
      });
    }
    reject((run, find) => run.events.splice(run.events.indexOf(find('A', 'guest-exit')), 0,
      read('pending', vm).events.find(row => row.event === 'resume-pending')));
    reject(run => run.events.push({ id: 'A', event: 'halt', daemonStopped: true }));
  });
});

test('while A is gone B and C must settle exactly once on the same winning branch', () => {
  eachScenario(['exit'], ({ vm, reject }) => {
    reject(run => run.events.findLast(row => row.event === 'confirm').connections = 2);
    reject((_, find) => find('B', 'audit 104').connections = 2);
    reject((_, find) => find('B', 'halt').connections = 2);
    if (vm) {
      reject((_, find) => find('B', 'audit 104').channels = [find('A', 'ready').ip]);
      reject((_, find) => find('B', 'halt').channels = [find('A', 'ready').ip]);
    }
    reject((_, find) => find('B', 'audit 103').creditedOnChain = true);
    reject((_, find) => find('C', 'audit 104').tip = find('C', 'audit 103').tip);
    reject((_, find) => find('C', 'audit 104').utxoHash = find('B', 'audit 103').utxoHash);
    reject((_, find) => find('C', 'audit 104').wallet.confirmations++);
    reject((_, find) => find('C', 'audit 104').wallet.spendableSats *= 2);
    reject((_, find) => find('C', 'audit 104').pending = 1);
    reject(run => run.events.pop());
  });
});
