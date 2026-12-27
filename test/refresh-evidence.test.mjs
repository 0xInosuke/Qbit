import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyRefresh } from '../lab/refresh-evidence.mjs';

const path = new URL('../evidence/v0.12-dev.37/refresh.json', import.meta.url);
const report = JSON.parse(readFileSync(path));

test('the VM control downloads both pages and the refresh cancels before headers', () => {
  const copy = structuredClone(report);
  verifyRefresh(copy);
  assert.deepEqual(copy, report);
});

const cases = [
  ['an unrelated build', r => { r.daemon_sha256 = r.events[3].tip; }],
  ['a different transport', r => { r.source_sha256['core/relay-transport.mjs'] = r.events[3].tip; }],
  ['a removed VM identity', (_, e) => { delete e[1].boot; }],
  ['a different pinned peer', (_, e) => { e[2].peers.reverse(); }],
  ['extra commands', (_, e) => { e.splice(14, 0, e[5]); }],
  ['an unreported body in the control', (_, e) => { e[8].sync.duplicate = 0; }],
  ['an early release', (_, e) => { e[9].delayMs = e[8].graceMs; }],
  ['a cancellation in the control', (_, e) => { e[9].closedBeforeHeaders = true; }],
  ['a changed byte count on both sources', (_, e) => { e[13].bytes++; e[16].fullBytes++; }],
  ['a cancelled body counted as empty after headers', (_, e) => { e[16].closedBeforeHeaders = false; }],
  ['an old anchor on both sides', (_, e) => {
    e[16].anchors[1] = e[15].requests[2].anchor = e[3].tip;
  }],
  ['a missing reissue', (_, e) => { e[15].requests.pop(); }],
  ['a retry before the alternate', (_, e) => { e[15].requests.reverse(); }],
  ['an unrecorded refresh', (_, e) => { delete e[15].sync.sources[0].refreshed; }],
  ['a cancelled alternate', (_, e) => { e[15].requests[1].cancelled = true; }],
  ['a suppressed duplicate', (_, e) => { e[15].sync.sources[0].duplicate++; }],
  ['a reused ledger on all nodes', (_, e) => {
    for (const audit of e.slice(16, 19)) audit.utxoHash = e[9].utxoHash;
  }],
  ['a clean shutdown on the wrong tip', (_, e) => { e[19].tip = e[3].tip; }],
];

for (const [reason, edit] of cases) {
  test('delayed page verification rejects ' + reason, () => {
    const copy = structuredClone(report);
    edit(copy, copy.events);
    assert.throws(() => verifyRefresh(copy), { code: 'ERR_ASSERTION' });
  });
}
