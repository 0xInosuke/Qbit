import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {options,startWallet} from '../wallet/server.mjs';

const read=name=>JSON.parse(readFileSync(new URL('../evidence/'+name+'.json',import.meta.url)));
const daemon=read('v0.8/stability').daemon_sha256;
const report=name=>read('v0.11-dev.2/'+name);
const args=['--datadir','/lab','--rpcport','18443','--wallet','bob'];
const address='qbcrt1z'+'p'.repeat(58);

test('Wallet reader opts into a single exact receiving request only from the terminal',()=>{
  assert.equal(options(args).receive,undefined);
  const request=['--receive',address,'--amount','0.00000001'];
  assert.deepEqual(options([...args,...request]).receive,{address,expectedSats:1});
  for(const tail of [request.slice(0,2),request.slice(2),[...request,...request],['--receive',address,'--amount','2e-2']])
    assert.throws(()=>options([...args,...tail]));
  assert.throws(()=>options(['--binary','qbitd-lab',...request],true));
});

test('Wallet viewer withholds a receiving link if its initial verification fails',async()=>{
  const offline=async()=>{throw new Error('private diagnostics')};
  await assert.rejects(startWallet({rpc:offline,wallet:offline,receive:{address,expectedSats:1}}),
    {message:'Cannot verify this receiving request'});
});

test('Archived loopback session distinguishes unrelated, mismatched and repeated payments',()=>{
  const s=report('session');
  assert.equal(s.result,'pass');
  assert.equal(s.binarySha256,daemon);
  for(const flag of ['foreignRefused','queryOverrideDenied','unrelatedExcluded','receiverLocked',
    'staleAddressRemoved','oneSatMismatchReviewed','unchangedOnRead','level4']) assert.equal(s[flag],true,flag);
  const payment=250000000;
  assert.deepEqual(s.events.map(e=>[e.height,e.status,e.confirmed,e.pending,e.outputs]),[
    [103,'waiting',0,0,0],[103,'waiting',0,0,0],[103,'pending',0,payment,1],
    [103,'pending',0,payment,1],[104,'confirmed',payment,0,1],
    [104,'review',payment,payment,2],[105,'review',2*payment,0,2]
  ]);
});

test('Archived wallet browser follows rollback and clears unavailable receiving details',()=>{
  const b=report('browser');
  assert.equal(b.result,'pass');
  assert.equal(b.scriptErrors,0);
  assert.deepEqual(b.requestStates,['pending','confirmed','pending','confirmed']);
  assert.deepEqual(b.observations,[[103,7,2.5],[104,9.5,0],[105,7,2.5],[106,9.5,0]]);
  assert.deepEqual(b.viewportWidths,[1340,390]);
  for(const flag of ['copiedOnlyAddress','staleAddressRemoved','mismatchCopyDisabled','unauthorizedHidden',
    'fragmentRemoved','reloadDisconnected','hideSurvivedRefresh','staleLockUnknown','rollbackWarningCleared'])
    assert.equal(b[flag],true,flag);
});

test('Archived disconnected spend from the restored backup conserves every satoshi',()=>{
  const p=report('spend');
  assert.equal(p.result,'pass');
  assert.equal(p.binarySha256,daemon);
  assert.deepEqual(p.heights,{backup:101,receipt:102,spend:103});
  for(const id of [p.inputTxid,p.spendTxid]) assert.match(id,/^[0-9a-f]{64}$/);
  assert.notEqual(p.inputTxid,p.spendTxid);
  assert.deepEqual([p.inputs,p.inputSats,p.returnedSats,p.receiptCount,p.receiptConfirmations],[1,700000000,250000000,1,2]);
  assert.equal(p.inputSats,p.returnedSats+p.changeSats+p.feeSats);
  assert.equal(p.feeSats,2*p.vsize);
  assert.equal(p.changeSats,p.finalSpendableSats);
  assert.deepEqual(p.witnessBytes,[3309,1952]);
  for(const flag of ['originalUnloaded','backupUnchanged','restoredLocked','watchOnlyRejected',
    'otherWalletRejected','changeRejected','originalSpent','changeUnspent','level4','cleanShutdown'])
    assert.equal(p[flag],true,flag);
});
