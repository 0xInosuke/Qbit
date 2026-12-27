import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyArchive, verifyInterop, verifyPayment } from '../lab/verify-mldsa.mjs';

const fixture = JSON.parse(readFileSync(new URL('../evidence/v0.12-dev.1/interop.json', import.meta.url)));

test('the live Java receipt and the separate VM trial replay offline', verifyArchive);

test('the Java signature binds the recorded input, output and transaction ID', () => {
  const { javaWitness: w, network } = fixture;
  for (const change of [
    { inputTxid: 'aa'.repeat(32) }, { vout: 1 - w.vout }, { amountSats: w.amountSats + 1 },
    { destination: '5220' + 'aa'.repeat(32) }, { digest: 'bb'.repeat(32) },
    { signature: w.signature.slice(2) }, { signature: '00'.repeat(3309) },
    { publicDer: w.publicDer + '00' }, { spendId: w.inputTxid },
  ]) assert.throws(() => verifyPayment({ ...w, ...change }, network));
});

test('mempool, block and balance records must agree on the signed payment', () => {
  for (const alter of [
    n => n.credit.txBytesReceivedABC[2]--,
    n => n.spend.txBytesSentABC[1] = 0,
    n => n.spend.txid = n.credit.txid,
    n => n.spend.feeSats++,
    n => n.spendableSats++,
    n => n.pendingSats = 0,
    n => n.height--,
    n => n.minerWallets++,
    n => n.cleanShutdown = false,
  ]) {
    const network = structuredClone(fixture.network);
    alter(network);
    assert.throws(() => verifyPayment(fixture.javaWitness, network));
  }
});

test('a partial Java or C++ run cannot count as full interoperability evidence', () => {
  for (const alter of [
    r => r.java.nodeWitnesses--,
    r => r.java.malformed = 0,
    r => r.java.accepted++,
    r => r.native = null,
    r => r.network = null,
  ]) {
    const report = structuredClone(fixture);
    alter(report);
    assert.throws(() => verifyInterop(report));
  }
});
