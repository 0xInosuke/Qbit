// Check the two local HTTP sessions on C against its wallet. The request
// replay then ties that wallet to A's payment and B's wallet-free index.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyArchive as previous, verifyViewTrials } from './verify-payer-view.mjs';
import { verifyArchive as originalRequests, verifyCurrentRequests } from './verify-requests.mjs';

const directory = new URL('../evidence/v0.11-dev.22/', import.meta.url);
const sources = [
  'lab/receiver-view-guest.mjs', 'lab/receiver-view.mjs', 'wallet/server.mjs', 'wallet/rpc.mjs',
  'native/rpc.mjs', 'shared/rpc-transport.mjs', 'shared/viewer-http.mjs', 'shared/viewer-options.mjs',
  'wallet/public/app.js', 'wallet/public/index.html', 'wallet/public/style.css', 'wallet/public/favicon.svg',
];
const checkpoints = new Set(['backup', 'audit 101', 'audit 102', 'restore', 'audit 103', 'audit 104']);

function checkSources(hashes) {
  const remaining = { ...hashes };
  for (const path of sources) {
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    assert.equal(remaining[path], createHash('sha256').update(bytes).digest('hex'), 'Source mismatch for ' + path);
    delete remaining[path];
  }
  return remaining;
}

function expectedView(row, prior) {
  const { spendableSats, pendingSats, receive } = row.wallet;
  // At restore the failed read belongs to the retiring session. Every
  // failure must withhold both requests, even when the tip has not moved.
  const fallback = prior ? {
    height: prior.height, tip: prior.tip, stale: true, walletLocked: null, receipts: [], requestHidden: true,
  } : null;
  return {
    height: row.height, tip: row.tip, peers: 1, walletLocked: true, stale: false, spendableSats, pendingSats,
    paid: { ...receive, saved: true }, unpaid: { ...row.untouched, saved: true },
    separateSessions: true, fallback,
    ...(row.event === 'restore' && { previousSessionRejected: true }),
  };
}

export function verifyReceiverView(run, vm) {
  assert.equal(typeof vm, 'boolean');
  const hashes = checkSources(run.source_sha256);
  let prior;
  const events = run.events.map(row => {
    const observed = row.id === 'C' && checkpoints.has(row.event);
    assert.equal(Object.hasOwn(row, 'viewer'), observed, row.id + ' ' + row.event);
    if (!observed) return row;
    const { viewer, ...event } = row;
    assert.deepEqual(viewer, expectedView(event, prior));
    prior = event;
    return event;
  });
  return verifyCurrentRequests({ ...run, source_sha256: hashes, events }, vm);
}

export function verifyReceiverTrials(read, suffix = '') {
  const ids = verifyViewTrials(read, suffix);
  for (const mode of ['proc', 'vm']) {
    ids.push(...verifyReceiverView(read('receiver-' + mode + suffix), mode === 'vm'));
  }
  const all = [...originalRequests(), ...ids];
  assert.equal(new Set(all).size, all.length, 'Expected independent receiver and payer trials');
  return ids;
}

export function verifyArchive() {
  const current = verifyReceiverTrials(name => JSON.parse(readFileSync(new URL(name + '.json', directory))));
  const ids = [...previous(), ...current];
  assert.equal(new Set(ids).size, ids.length, 'Expected fresh trials after dev.21');
  return current;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified isolated receiver sessions, restored requests, ledger changes and payer controls.');
}
