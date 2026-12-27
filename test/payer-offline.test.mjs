import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyArchive, verifyHistoricalPayerOffline } from '../lab/verify-payer-offline.mjs';

function mutate(hooks, vm = false) {
  const path = '../evidence/v0.11-dev.9/payer-' + (vm ? 'vm' : 'proc') + '.json';
  const report = JSON.parse(readFileSync(new URL(path, import.meta.url)));
  for (const change of hooks) {
    const copy = structuredClone(report);
    change(copy.events, copy);
    assert.throws(() => verifyHistoricalPayerOffline(copy, vm));
  }
}

test('payer offline reports cover independent process and VM transfers', () => {
  verifyArchive();
});

test('native relay must precede a real payer crash and a confirmation without the payer', () => {
  mutate([
    rows => rows[7].feeSats++, rows => rows[8].signedDigest = rows[8].txid,
    rows => rows[9].txSentBytes = 0, rows => rows[10].txSentBytes++,
    rows => rows[11].signal = 'SIGTERM', rows => rows[11].noDump = false,
    rows => rows[11].lastTip = rows[13].tip, rows => rows[12].connections++,
    rows => rows[14].pending++, rows => rows[15].wallet.spendableSats--,
    rows => rows.splice(11, 1), rows => rows.splice(15, 0, rows.splice(16, 1)[0]),
  ]);
});

test('recovery requires a native block before wallet load and the same single debit on a locked wallet', () => {
  mutate([
    rows => rows[16].blockBytes = 0, rows => rows[16].loadedAfterSync = false,
    rows => rows[16].txSentBytes++, rows => rows[16].input = rows[16].txid,
    rows => rows[16].balance.locked = false, rows => rows[16].balance.reserve--,
    rows => rows[16].balance.spendableSats--, rows => rows[16].balance.pendingSats++,
    rows => rows[16].utxoHash = rows[11].utxoHash, rows => rows[17].oldInputOnChain = true,
    rows => rows[18].wallet.confirmations++, rows => rows[18].tip = rows[11].lastTip,
    rows => rows.push(rows[21]), rows => rows[21].daemonStopped = false,
  ]);
});

test('VM evidence binds source digests, independent boots and the correct authenticated peers', () => {
  mutate([
    (rows, report) => delete report.source_sha256['lab/payer-offline-guest.mjs'],
    (rows, report) => report.all_guests_powered_off = false,
    rows => rows[1].peers.reverse(), rows => rows[12].channels = [rows[1].ip],
    rows => rows[16].boot = rows[2].boot, rows => rows[17].channels.pop(),
  ], true);
});
