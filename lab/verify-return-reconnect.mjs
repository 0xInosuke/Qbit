// A fresh miner observation must identify the original transaction after
// losing the link. The same-link control withholds its reply as well.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertFreshReplyIds } from './verify-return-reply.mjs';
import { verifyArchivedReconnectSpend, verifyLostReplySpend, verifyReconnectSpend } from './verify-spend.mjs';

const modes = ['single', 'double', 'control'];
const base = new URL('../evidence/v0.12-dev.6/', import.meta.url);
const archived = name => JSON.parse(readFileSync(new URL(name + '.json', base)));

export function verifyReconnect(run, vm, mode) {
  assert.ok(modes.includes(mode), 'Unknown reconnection scenario');
  return verifyArchivedReconnectSpend(run, vm, mode !== 'single', mode !== 'control');
}

export function verifyCurrentReconnect(run, vm, mode) {
  assert.ok(modes.includes(mode), 'Unknown reconnection scenario');
  if (mode === 'control') return verifyLostReplySpend(run, vm, true);
  return verifyReconnectSpend(run, vm, mode === 'double');
}

function collect(read, suffix, verify) {
  const ids = [];
  for (const topology of ['proc', 'vm']) {
    for (const mode of modes) {
      const run = read(mode + '-' + topology + suffix);
      ids.push(...verify(run, topology === 'vm', mode));
    }
  }
  return ids;
}

export function verifyReconnectTrials(read, suffix = '') {
  const ids = collect(read, suffix, verifyReconnect);
  assertFreshReplyIds(ids);
  return ids;
}

export function verifyArchive() {
  return verifyReconnectTrials(archived);
}

export function assertFreshReconnectIds(ids) {
  assertFreshReplyIds([...collect(archived, '', verifyReconnect), ...ids]);
}

export function verifyCurrentReconnectTrials(read, suffix = '') {
  const ids = collect(read, suffix, verifyCurrentReconnect);
  assertFreshReconnectIds(ids);
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified interrupted receipts, independent recovery on fresh connections and single settlement.');
}
