// Offline replay only. Runtime and network observations remain measurements from the live trial.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { preparePayment, publicIdentity } from './interop-payment.mjs';
import { checkCases, javaCases, readCases } from '../test-support/mldsa-vectors.mjs';
import { verifyResume } from './verify-return-resume.mjs';

const read = path => JSON.parse(readFileSync(new URL('../evidence/' + path, import.meta.url)));
const daemon = read('v0.9/guard.json').daemonSHA256;
const hash = /^[a-f0-9]{64}$/;

function relay(payment, txid, height, vout, amountSats, feeSats) {
  const [out, forwarded, last] = payment.txBytesSentABC;
  assert.ok(Number.isSafeInteger(out) && Number.isSafeInteger(forwarded));
  assert.ok(out > 0 && forwarded > 0);
  assert.equal(last, 0);
  assert.deepEqual(payment, { txid, height, vout, amountSats, feeSats,
    txBytesSentABC: [out, forwarded, 0], txBytesReceivedABC: [0, out, forwarded] });
}

export function verifyPayment(witness, network) {
  const { inputTxid, vout, amountSats, destination, publicDer, digest, spendId, signature } = witness;
  assert.match(publicDer, /^[0-9a-f]{3948}$/);
  assert.match(signature, /^[0-9a-f]{6618}$/);
  assert.match(destination, /^5220[0-9a-f]{64}$/);
  const identity = publicIdentity(Buffer.from(publicDer, 'hex'));
  const payment = preparePayment({ txid: inputTxid, vout, amountSats,
    destination: Buffer.from(destination, 'hex') }, identity);
  assert.equal(payment.digest.toString('hex'), digest);
  assert.equal(payment.spendId, spendId);
  payment.assemble(Buffer.from(signature, 'hex'));
  assert.notEqual(inputTxid, spendId);

  const { credit, spend, tip, utxoHash } = network;
  assert.match(tip, hash);
  assert.match(utxoHash, hash);
  relay(credit, inputTxid, 102, vout, amountSats, 2910);
  relay(spend, spendId, 103, 0, amountSats - 10_000, 10_000);
  assert.deepEqual(network, {
    processes: 3, peerCounts: [1, 2, 1], minerWallets: 0, credit, spend,
    tip, height: 103, utxoHash, pendingSats: spend.amountSats, spendableSats: spend.amountSats,
    walletLocked: true, cleanShutdown: true, binarySha256: daemon,
  });
}

export function verifyInterop(report) {
  const { started, completed, node, openssl, nodeVerdicts, java, javaWitness, native, network } = report;
  assert.ok(Date.parse(completed) > Date.parse(started));
  assert.match(node, /^v24\./);
  assert.match(openssl, /^3\./);
  const rows = readCases();
  assert.deepEqual(checkCases(rows), nodeVerdicts);
  const subset = javaCases(rows);
  const accepted = subset.filter(c => c.valid).length;
  assert.equal(java.provider, 'SUN');
  assert.match(java.runtime, /^25[.\-+]/);
  assert.equal(java.vectors, subset.length);
  assert.equal(java.accepted, accepted);
  assert.equal(java.nodeWitnesses, 2);
  assert.ok([java.rejected, java.malformed].every(n => Number.isSafeInteger(n) && n >= 0));
  assert.equal(java.rejected + java.malformed, subset.length - accepted);
  assert.match(native.binarySha256, hash);
  assert.deepEqual(native, { binarySha256: native.binarySha256, accepted: 3, rejected: 2 });
  verifyPayment(javaWitness, network);
}

export function verifyArchive() {
  const current = read('v0.12-dev.1/interop.json');
  const vm = read('v0.12-dev.1/confirmed-vm.json');
  const previous = read('v0.11-dev.25/confirmed-vm.json');
  verifyInterop(current);
  verifyResume(vm, true, 'confirmed');
  assert.ok(Date.parse(vm.started_utc) > Date.parse(previous.completed_utc));
  assert.notEqual(vm.events.at(-1).tip, previous.events.at(-1).tip);
  assert.notEqual(vm.events.at(-1).tip, current.network.tip);
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified ML-DSA-65 cases, Java payment and separate VM recovery records.');
}
