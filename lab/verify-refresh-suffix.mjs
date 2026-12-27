// Verify C's two authenticated downloads against A's offer and B's
// independent prefix and suffix requests, including the delayed reply.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GENESIS } from '../core/private-relay.mjs';
import { verifyRefresh } from './refresh-evidence.mjs';
import { verifyStability } from './verify-stability.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const hosts = { A: '10.17.17.1', B: '10.17.17.2', C: '10.17.17.3' };
const hash = /^(?!0{64}$)[0-9a-f]{64}$/;
const bootId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Each block in this fixture contains a single fixed-size coinbase.
// Account for the decimal widths of both heights in each JSON envelope.
function bytes(start, end) {
  return Buffer.byteLength(JSON.stringify({
    version: 1, genesis: GENESIS, anchor: GENESIS, anchorHeight: start,
    tip: GENESIS, tipHeight: end, blocks: Array(end - start).fill('00'.repeat(248)),
  }));
}

function transfer(start, anchor, middle, refresh) {
  const prefix = bytes(start, start + 8);
  const primary = refresh ? bytes(start + 8, start + 16) : bytes(start, start + 16);
  const requests = [
    { host: hosts.A, anchor, bytes: refresh ? 0 : primary, cancelled: refresh },
    { host: hosts.B, anchor, bytes: prefix, cancelled: false },
  ];
  if (refresh) requests.push({ host: hosts.A, anchor: middle, bytes: primary, cancelled: false });

  const duplicate = refresh ? 0 : 8;
  const common = { ok: true, accepted: 8, staged: 0 };
  const sources = [
    { ...common, host: hosts.A, duplicate, received: 8 + duplicate, bytes: primary },
    { ...common, host: hosts.B, duplicate: 0, received: 8, bytes: prefix },
  ];
  if (refresh) sources[0].refreshed = true;
  const sync = { sources, accepted: 16, staged: 0, duplicate, received: 16 + duplicate, bytes: primary + prefix };
  return { graceMs: 1500, requests, sync };
}

export function verifySuffix(report = JSON.parse(read('evidence/v0.12-dev.38/suffix.json'))) {
  const prior = JSON.parse(read('evidence/v0.12-dev.37/refresh.json'));
  verifyRefresh(prior);
  assert.equal(report.result, 'pass');
  assert.equal(report.topology, prior.topology);
  assert.equal(report.daemon_sha256, prior.daemon_sha256);
  assert.equal(report.all_guests_powered_off, true);
  assert.ok(Date.parse(prior.completed_utc) < Date.parse(report.started_utc));
  assert.ok(Date.parse(report.started_utc) < Date.parse(report.completed_utc));
  const driver = 'lab/refresh_suffix.py';
  assert.deepEqual(report.source_sha256, {
    ...prior.source_sha256, [driver]: createHash('sha256').update(read(driver)).digest('hex'),
  });

  const { events } = report;
  assert.ok(Array.isArray(events) && events.length === 26);
  const seen = new Set(prior.events.flatMap(row => [row.tip, row.utxoHash, row.boot]));
  const boots = new Map();
  const tips = new Map([[0, GENESIS]]);
  let index = 0;

  function fresh(value, pattern) {
    assert.equal(typeof value, 'string');
    assert.match(value, pattern);
    assert.ok(!seen.has(value), 'Reused observation');
    seen.add(value);
    return value;
  }

  function take(id, event, height, extra = {}) {
    const chainwork = (2 * (height + 1)).toString(16).padStart(64, '0');
    assert.deepEqual(events[index++], {
      id, boot: boots.get(id), event, height, chainwork, tip: tips.get(height), pending: 0, ...extra,
    });
  }

  function mine(height) {
    tips.set(height, fresh(events[index].tip, hash));
    take('A', 'mine', height);
  }

  function seed(height) {
    take('B', 'seed', height, {
      anchor: tips.get(height - 8), bytes: bytes(height - 8, height), accepted: 8, duplicate: 0, staged: 0,
    });
  }

  const { kernel, node } = events[0];
  assert.match(kernel, /^\d+\.\d+\./);
  assert.match(node, /^v24\.\d+\.\d+$/);
  for (const [id, ip] of Object.entries(hosts)) {
    boots.set(id, fresh(events[index].boot, bootId));
    take(id, 'ready', 0, {
      kernel, node, core: 320100, ip, peers: Object.values(hosts).filter(host => host !== ip), offline: false,
    });
  }

  for (const start of [0, 16]) {
    const refresh = start === 16;
    const end = start + 16;
    mine(start + 8);
    seed(start + 8);
    mine(end);
    take('A', refresh ? 'hold-refresh' : 'hold-control', end);
    if (!refresh) {
      take('C', 'control', start + 8);
      take('A', 'release', end);
    }
    const anchor = tips.get(start);
    const middle = tips.get(start + 8);
    const expected = transfer(start, anchor, middle, refresh);
    take('C', refresh ? 'refresh' : 'collect', end, expected);

    const { delayMs, utxoHash } = events[index];
    assert.ok(Number.isSafeInteger(delayMs) && delayMs > expected.graceMs);
    const audit = { verified: true, utxoHash: fresh(utxoHash, hash) };
    take('A', 'audit', end, {
      ...audit, delayMs, fullBytes: bytes(start, end), closedBeforeHeaders: refresh,
      anchors: refresh ? [anchor, middle] : [anchor],
    });
    seed(end);
    for (const id of 'BC') take(id, 'audit', end, audit);
  }
  for (const id of 'CBA') take(id, 'halt', 32, { daemonStopped: true });
  assert.equal(index, events.length);
}

// The reboot trial uses fresh guests and the regular follower. It must
// remain independent of both the delayed-header run and the last reboot.
export function verifyReboot(report = JSON.parse(read('evidence/v0.12-dev.38/reboot.json'))) {
  const suffix = JSON.parse(read('evidence/v0.12-dev.38/suffix.json'));
  const previous = JSON.parse(read('evidence/v0.12-dev.37/stability.json'));
  assert.ok(Date.parse(suffix.completed_utc) < Date.parse(report.started_utc));
  verifyStability(undefined, undefined, report);
  const earlier = new Set();
  for (const row of [...previous.events, ...suffix.events]) {
    for (const key of ['boot', 'recipient', 'txid', 'tip', 'utxoHash']) earlier.add(row[key]);
  }
  for (const row of report.events) {
    for (const key of ['boot', 'recipient', 'txid', 'tip', 'utxoHash']) {
      if (row[key] !== undefined && row[key] !== GENESIS) assert.ok(!earlier.has(row[key]));
    }
  }
}

if (import.meta.main) {
  verifySuffix();
  verifyReboot();
  console.log('Verified two 16-block transfers, the eight-block suffix and a separate guest reboot.');
}
