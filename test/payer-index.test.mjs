import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyDelayedReorg, verifyIndexedReorg } from '../lab/verify-payer-reorg.mjs';
import { verifyDelayedArchive, verifyIndexedArchive } from '../lab/verify-payment-pending.mjs';

const directory = new URL('../evidence/v0.11-dev.14/', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL(name + '.json', directory)));

function rejectChanges(changes) {
  for (const mode of ['proc', 'vm']) {
    const original = read('delayed-' + mode);
    verifyIndexedReorg(original, mode === 'vm', 'delayed');
    for (const change of changes) {
      const report = structuredClone(original);
      const index = event => report.events.find(row => row.id === 'A' && row.event === event).index;
      change(index, report);
      assert.throws(() => verifyIndexedReorg(report, mode === 'vm', 'delayed'), String(change));
    }
  }
}

test('indexed restarts use fresh branches, test wallets and the current explorer sources', () => {
  const ids = [...verifyDelayedArchive(), ...verifyIndexedArchive()];
  assert.equal(ids.length, new Set(ids).size);
  for (const [name, timing] of [['reorg', 'late'], ['pending', 'pending'], ['repeat', 'repeat'], ['delayed', 'delayed']]) {
    const prior = read('../v0.11-dev.13/' + name + '-proc');
    const current = read(name + '-proc');
    assert.throws(() => verifyIndexedReorg(prior, false, timing));
    assert.throws(() => verifyDelayedReorg(current, false, timing));
    for (const file of ['native/index.mjs', 'native/receipt.mjs', 'lab/payer-index.mjs']) {
      const copy = structuredClone(current);
      delete copy.source_sha256[file];
      assert.throws(() => verifyIndexedReorg(copy, false, timing));
    }
  }
});

test('an orphaned confirmation disappears and the cold pool gives neither output a receipt', () => {
  rejectChanges([
    index => index('audit 102').confirmations = 0,
    index => index('resume-twice').replacement = index('audit 102').tip,
    index => index('resume-twice').blockHash = index('audit 102').tip,
    index => index('cold-start').txid = index('pending').txid,
    index => index('cold-start').recipient = index('pending').recipient,
    index => index('cold-start').change = index('pending').change,
    index => index('cold-start').txCount++,
    index => index('restore-pool').recipient.pendingSats = 0,
  ]);
});

test('the isolated index remains current locally and reads only the new block on reconnect', () => {
  rejectChanges([
    index => index('pending').readBlocks--,
    index => index('resume-twice').readBlocks = 1,
    index => index('restore-pool').readBlocks++,
    index => index('still-pending').peers++,
    index => index('still-pending').stale = true,
    index => index('still-pending').tip = index('catch-up').tip,
    index => index('still-pending').recipient.receivedSats = 700_000_000,
    index => index('catch-up').readBlocks = 0,
    index => index('catch-up').readBlocks = 105,
    index => index('audit 104').readBlocks++,
  ]);
});

test('settlement preserves each output once and keeps change separate from the recipient', () => {
  rejectChanges([
    index => index('catch-up').change.address = index('catch-up').recipient.address,
    index => index('catch-up').recipient.balanceSats *= 2,
    index => index('catch-up').recipient.pendingSats = 700_000_000,
    index => index('catch-up').blockTransactions++,
    index => index('catch-up').confirmations++,
    index => index('catch-up').feeSats = 0,
    index => index('audit 104').recipient.txCount++,
    index => index('audit 104').change.spendableSats -= 2910,
    index => index('audit 104').txid = index('pending').tip,
    (_, report) => delete report.events.find(r => r.event === 'catch-up').index,
  ]);
});
