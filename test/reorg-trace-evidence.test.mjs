import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyTracedReorg, verifyIndexedReorg } from '../lab/verify-payer-reorg.mjs';

function read(revision, scenario, vm) {
  const mode = vm ? 'vm' : 'proc';
  const path = `../evidence/v0.11-dev.${revision}/${scenario}-${mode}.json`;
  return JSON.parse(readFileSync(new URL(path, import.meta.url)));
}

function eachTrial(check) {
  for (const scenario of ['repeat', 'delayed']) {
    for (const vm of [false, true]) {
      const original = read(17, scenario, vm);
      const ids = verifyTracedReorg(original, vm, scenario);
      function reject(change) {
        const copy = structuredClone(original);
        const payer = event => copy.events.find(row => row.id === 'A' && row.event === event);
        change(payer, copy);
        assert.throws(() => verifyTracedReorg(copy, vm, scenario), { name: 'AssertionError' }, String(change));
      }
      check({ original, ids, scenario, vm, reject });
    }
  }
}

test('the two restart timings require distinct payments, boots and branch histories', () => {
  const all = [];
  eachTrial(({ original, ids, scenario, vm }) => {
    all.push(...ids);
    assert.throws(() => verifyTracedReorg(original, !vm, scenario));
    const other = scenario === 'repeat' ? 'delayed' : 'repeat';
    assert.throws(() => verifyTracedReorg(original, vm, other));
  });
  assert.equal(new Set(all).size, all.length);
});

test('traced and historical indexed runs require their own controller, guest and events', () => {
  eachTrial(({ original, scenario, vm, reject }) => {
    const previous = read(scenario === 'repeat' ? 15 : 16, scenario, vm);
    verifyIndexedReorg(previous, vm, scenario);
    assert.throws(() => verifyTracedReorg(previous, vm, scenario));
    assert.throws(() => verifyIndexedReorg(original, vm, scenario));
    for (const path of ['lab/payer-reorg.py', 'lab/payer-reorg-guest.mjs']) {
      reject((_, copy) => copy.source_sha256[path] = previous.source_sha256[path]);
      const mixed = structuredClone(previous);
      mixed.source_sha256[path] = original.source_sha256[path];
      assert.throws(() => verifyIndexedReorg(mixed, vm, scenario));
    }
    reject((_, copy) => copy.events = previous.events);
    assert.throws(() => verifyIndexedReorg({ ...previous, events: original.events }, vm, scenario));
  });
});

test('both forced exits require a clean boundary and all recovery helpers', () => {
  eachTrial(({ reject }) => {
    for (const path of ['lab/interrupt-recovery.mjs', 'lab/reorg-recovery.mjs', 'lab/payer-resume.mjs']) {
      reject((_, copy) => delete copy.source_sha256[path]);
    }
    for (const event of ['crash', 'crash-pending']) {
      reject(payer => delete payer(event).cookieCleared);
      reject(payer => payer(event).cookieCleared = false);
      reject(payer => payer(event).noDump = false);
      reject(payer => payer(event).signal = 'SIGTERM');
    }
  });
});

test('each recovery trace must contain the exact ordered steps through the index check', () => {
  eachTrial(({ scenario, reject }) => {
    const last = scenario === 'repeat' ? 'rejoin' : 'catch-up';
    for (const event of ['resume-twice', 'cold-start', 'restore-pool', last]) {
      reject(payer => delete payer(event).recovery);
      reject(payer => payer(event).recovery.shift());
      reject(payer => payer(event).recovery.pop());
      reject(payer => payer(event).recovery.splice(-2, 2, 'index', 'status'));
      reject(payer => payer(event).recovery.push('index'));
      reject(payer => payer(event).recovery[1] = { phase: 'startup' });
    }
    reject(payer => payer('resume-twice').recovery.splice(4, 3, 'wallet-load', 'pool', 'branch'));
    reject(payer => payer('cold-start').recovery.splice(2, 2, 'pool', 'isolation'));
    reject(payer => payer('restore-pool').recovery.splice(1, 2, 'wallet-load', 'pool'));
    reject(payer => payer('audit 104').recovery = payer(last).recovery);
    if (scenario === 'delayed') reject(payer => payer('still-pending').recovery = payer('restore-pool').recovery);
  });
});

test('complete traces cannot substitute for wallet, pool, ledger and explorer agreement', () => {
  eachTrial(({ scenario, reject }) => {
    const last = scenario === 'repeat' ? 'rejoin' : 'catch-up';
    reject(payer => payer('resume-twice').sequenceAfterLoad++);
    reject(payer => payer('cold-start').inputUnspent = false);
    reject(payer => payer('cold-start').networkactive = true);
    reject(payer => payer('restore-pool').sequence++);
    reject(payer => payer('restore-pool').balance.locked = false);
    reject(payer => payer(last).utxoHash = payer('crash').utxoHash);
    reject(payer => payer(last).index.recipient.pendingSats++);
    reject(payer => payer('audit 104').balance.spendableSats--);
    if (scenario === 'delayed') {
      reject(payer => payer('catch-up').blockBytes = 0);
      reject(payer => payer('still-pending').sequence++);
    }
  });
});
