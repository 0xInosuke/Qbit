// Reconcile public, sanitized observations from two independent disposable labs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const load=name=>JSON.parse(readFileSync(new URL('../evidence/'+name+'.json',import.meta.url)));
const http=load('v0.11-dev.1/http');
const ui=load('v0.11-dev.1/browser');

test('offline wallet checks used the guarded daemon and three fixed wallet reads',()=>{
  assert.equal(http.binarySha256,load('v0.8/stability').daemon_sha256);
  assert.equal(http.result,'pass');
  assert.deepEqual(http.methods,['getqbitbalance','getwalletinfo','listtransactions']);
  for (const name of ['crossSessionRejected','unloadedLockUnknown','reloaded','readOnly','level4','cleanShutdown'])
    assert.equal(http[name],true);
  assert.deepEqual(http.automatic,{before:103,after:104,seconds:3});
});

test('the wallet page and API recorded the same rollback and single reconfirmation',()=>{
  const ids=[http.first,http.second,...http.events.map(e=>e.tip)];
  assert.equal(http.events.length,4);
  for (const id of ids) assert.match(id,/^[a-f0-9]{64}$/);
  assert.equal(new Set(ids).size,6);
  assert.equal(ui.result,'pass');
  assert.equal(ui.scriptErrors,0);
  assert.deepEqual(ui.viewportWidths,[1340,390]);
  for (const field of ['unauthorizedHidden','fragmentRemoved','reloadDisconnected','hideSurvivedRefresh',
    'filters','staleLockUnknown','rollbackWarningCleared']) assert.equal(ui[field],true);
  assert.deepEqual(ui.observations,[[103,7,2.5],[104,9.5,0],[105,7,2.5],[106,9.5,0]]);
  for (const [i,event] of http.events.entries()) {
    const [height,a,b]=ui.observations[i];
    assert.deepEqual(event,{height,tip:event.tip,walletLocked:true,spendableSats:a*1e8,
      pendingSats:b*1e8,receipts:2,secondStatus:b?'pending':'confirmed'});
  }
});
