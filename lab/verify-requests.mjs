// Validate every new request field before projecting the unchanged part of
// the native payment trial onto the original backup and reorg verifier.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { verifyReceive } from './verify-receive.mjs';

const bytes=path=>readFileSync(new URL('../'+path,import.meta.url));
const digest=path=>createHash('sha256').update(bytes(path)).digest('hex');
const read=path=>JSON.parse(bytes(path));
const added=['lab/requests.py','lab/requests-guest.mjs','wallet/requests.mjs','wallet/reservations.mjs'];
const checkpoints=['backup','audit 101','audit 102','restore','audit 103','audit 104'];

// Archives through ea28391 used this pair. A plain trial may use either
// complete revision. A viewer trial must use the current controller and guest.
const historical = new Map([
  ['lab/requests.py', 'bd8d550bdf73af2b012fd0c23805981e1b4e7bc4156274c93d8b6337df228dae'],
  ['lab/requests-guest.mjs', '50f3f387845d1e11e1460d80e5d3dfd0f621e75198d3f2abbadf550132b3182b'],
]);

function replay(run, vm, revision) {
  assert.deepEqual(Object.keys(run).sort(),['result','started_utc','completed_utc','topology',
    'daemon_sha256','source_sha256','events',vm?'all_guests_powered_off':'clean_shutdown'].sort());
  const hashes={...run.source_sha256};
  for (const path of added) {
    assert.equal(hashes[path],revision?.get(path) ?? digest(path),'Source mismatch for '+path);
    delete hashes[path];
  }
  assert.ok(Array.isArray(run.events));
  const ready=run.events.find(row=>row.id==='C' && row.event==='ready');
  assert.ok(Array.isArray(ready?.requests) && ready.requests.length===2);
  const [first,second]=ready.requests;
  for (const record of ready.requests) {
    assert.deepEqual(Object.keys(record).sort(),['address','expectedSats','id']);
    assert.match(record.id,/^[a-f0-9]{32}$/);
    assert.match(record.address,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
    assert.equal(record.expectedSats,700_000_000);
  }
  assert.ok(first.id<second.id);
  assert.notEqual(first.address,second.address);
  assert.equal(first.address,ready.recipient);
  const seen=[];
  const events=run.events.map(row=>{
    // Extra fields on other nodes or other events reach the original
    // verifier unmodified, which rejects unknown event fields.
    if (row===ready) {
      const {requests,...event}=row;
      return event;
    }
    if (row.id!=='C' || !checkpoints.includes(row.event)) return row;
    seen.push(row.event);
    const {requests,untouched,...event}=row;
    assert.deepEqual(requests,ready.requests);
    assert.deepEqual(untouched,{address:second.address,expectedSats:second.expectedSats,
      status:'waiting',pendingSats:0,confirmedSats:0,payments:[]});
    assert.equal(row.wallet?.receive?.address,first.address);
    assert.equal(row.wallet.receive.expectedSats,first.expectedSats);
    return event;
  });
  assert.deepEqual(seen,checkpoints);
  const identities=verifyReceive({...run,events,source_sha256:hashes},vm);
  return [...identities,first.id,second.id,second.address];
}

export function verifyRequests(run, vm) {
  const archived = run.source_sha256?.['lab/requests.py'] === historical.get('lab/requests.py');
  return replay(run, vm, archived ? historical : undefined);
}

export function verifyCurrentRequests(run, vm) {
  return replay(run, vm);
}

export function verifyArchive() {
  if (existsSync(new URL('../bin/qbitd-p2p',import.meta.url))) {
    assert.equal(digest('bin/qbitd-p2p'),read('evidence/v0.9/guard.json').daemonSHA256);
  }
  const ids=['proc','vm'].flatMap(mode=>
    replay(read('evidence/v0.11-dev.3/'+mode+'.json'),mode==='vm',historical));
  assert.equal(new Set(ids).size,ids.length,'Expected independent payment and request identities');
  return ids;
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two distinct requests per run through restore, rollback and reconfirmation.');
}
