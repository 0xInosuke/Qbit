import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyInclusionTrial, verifyStatusTrial } from '../lab/check-payment-status.mjs';

const load = (revision = 10) => JSON.parse(readFileSync(
  new URL('../evidence/v0.11-dev.' + revision + '/status.json', import.meta.url),
));

test('only a complete prior-block trial receives inclusion credit', () => {
  verifyInclusionTrial(load());
  for (const revision of [7, 8, 9]) {
    const older = load(revision);
    verifyStatusTrial(older);
    assert.throws(() => verifyInclusionTrial(older));
  }
  for (const field of ['previousBlocks', 'comparisons', 'reconciliations']) {
    const row = load();
    delete row[field];
    assert.throws(() => verifyInclusionTrial(row));
  }
});

test('prior-block evidence binds the saved hash to each rollback and same-height replacement', () => {
  for (const alter of [
    rows => rows.pop(),
    rows => rows[0].previousBlock.height++,
    rows => rows[1].previousBlock.active = true,
    rows => rows[2].blockHash = rows[0].blockHash,
    rows => rows[2].previousBlock.hash = rows[2].tip,
    rows => rows[2].previousBlock.outcome = 'unchanged',
    rows => rows[3].blockHash = rows[0].tip,
    rows => rows[4].previousBlock.outcome = 'reconfirmed',
    rows => rows[5].tip = rows[6].tip,
    rows => rows[6].previousBlock.active = true,
    rows => rows[7].previousBlock.hash = rows[0].tip,
    rows => rows[7].unexpected = true,
  ]) {
    const row = load();
    alter(row.previousBlocks.observations);
    assert.throws(() => verifyInclusionTrial(row));
    assert.throws(() => verifyStatusTrial(row));
  }
});

test('both unrelated payment and block pairings must fail with empty output', () => {
  for (const alter of [
    rows => rows.pop(),
    rows => rows[0].refused = false,
    rows => rows[1].emptyOutput = false,
    rows => rows[0].txid = rows[1].txid,
    rows => rows[1].hash = rows[0].hash,
  ]) {
    const row = load();
    alter(row.previousBlocks.unrelated);
    assert.throws(() => verifyInclusionTrial(row));
  }
});

test('a move from height 102 to 103 keeps one debit after the next block', () => {
  for (const alter of [
    m => m.empty = m.mined,
    m => m.extended = m.empty,
    m => m.txid = m.mined,
    m => m.afterMove.depth++,
    m => m.afterMove.blockHash = m.empty,
    m => m.afterMove.confirmedDebitSats *= 2,
    m => m.afterExtension.previousBlock.height = 102,
    m => m.afterExtension.previousBlock.active = false,
    m => m.afterExtension.pendingDebitSats++,
    m => m.afterExtension.blockHash = m.extended,
  ]) {
    const row = load();
    alter(row.previousBlocks.moved);
    assert.throws(() => verifyInclusionTrial(row));
  }
});

test('a confirmation block from a different exercise cannot be reused as independent evidence', async () => {
  const { verifyArchive, verifyInclusionRuns } = await import('../lab/verify-payment-inclusion.mjs');
  verifyArchive();
  const read = name => JSON.parse(readFileSync(new URL(
    '../evidence/v0.11-dev.10/' + name + '.json', import.meta.url,
  )));
  const report = read('status');
  const { moved } = report.previousBlocks;
  moved.extended = read('reorg-proc').events.find(row => row.event === 'resume').tip;
  moved.afterExtension.tip = moved.extended;
  verifyInclusionTrial(report);
  assert.throws(() => verifyInclusionRuns(name => name === 'status' ? report : read(name)), /independent/);
});
