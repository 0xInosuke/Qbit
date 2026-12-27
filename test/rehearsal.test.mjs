import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {rehearsalOptions,rehearse} from '../wallet/rehearse.mjs';
import {stagingOptions,stageRestore} from '../wallet/stage-restore.mjs';
import {verifyStage} from '../lab/check-stage-restore.mjs';

const pin='09'.repeat(32);
const args=['--binary','bin/qbitd-lab','--set','/private/recovery.qbitset','--fingerprint',pin];
const fixture=t=>{
  const root=mkdtempSync(join(tmpdir(),'qbit-rehearsal-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const [set,live,out]=['set','live','out'].map(name=>{
    const dir=join(root,name);
    mkdirSync(dir,{mode:0o700});
    return dir;
  });
  return {root,set,live,out,options:['--set',set,'--current',live,'--binary','bin/qbitd-lab','--fingerprint',pin]};
};

test('Rehearsal accepts an independent fingerprint and no operation or live RPC override',()=>{
  assert.deepEqual(rehearsalOptions(args),{binary:resolve('bin/qbitd-lab'),set:args[3],fingerprint:pin,current:undefined});
  for(const extra of [['--set',args[3]],['--binary','bin/qbitd-p2p'],['--into','/live'],
    ['--fingerprint',pin],['--datadir','/live'],['--rpcport','18443'],['--current','/private'],
    ['--current',args[3]+'/inside'],['--current',args[3]],['--current','relative'],['--'],['send']])
    assert.throws(()=>rehearsalOptions([...args,...extra]));
  assert.throws(()=>rehearsalOptions(args.slice(0,-2)));
  for(const bad of ['',pin.slice(1),pin+'0','A'.repeat(64),pin+'\n','g'.repeat(64)])
    assert.throws(()=>rehearsalOptions([...args.slice(0,-1),bad]));
});

test('A cancelled rehearsal cannot read, launch a daemon or publish a staged set',async t=>{
  const {options,out}=fixture(t);
  const signal=AbortSignal.abort();
  await assert.rejects(rehearse(options,signal),{name:'AbortError'});
  await assert.rejects(stageRestore([...options,'--into',out],signal),{name:'AbortError'});
  assert.deepEqual(readdirSync(out),[]);
});

test('Stage requires a separate empty private directory and a single explicit destination',t=>{
  const {root,set,live,out,options}=fixture(t);
  assert.equal(stagingOptions([...options,'--into',out]).into,out);
  assert.throws(()=>stagingOptions(options));
  assert.throws(()=>stagingOptions([...options,'--into',out,'--into',out]));
  const link=join(root,'alias');
  symlinkSync(out,link);
  const inside=join(live,'child');
  mkdirSync(inside,{mode:0o700});
  for(const path of [root,set,live,link,inside,join(root,'missing')])
    assert.throws(()=>stagingOptions([...options,'--into',path]));
  writeFileSync(join(out,'existing'),'untouched');
  assert.throws(()=>stagingOptions([...options,'--into',out]));
  assert.equal(readFileSync(join(out,'existing'),'utf8'),'untouched');
});

test('A non-lab executable cannot start a rehearsal or modify any of the supplied directories',async t=>{
  const {live,set,out,options}=fixture(t);
  const invalid=options.map(x=>x==='bin/qbitd-lab'?process.execPath:x);
  await assert.rejects(stageRestore([...invalid,'--into',out]),/could not be verified/);
  for(const dir of [live,set,out]) assert.deepEqual(readdirSync(dir),[]);
});

const report=()=>JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.4/stage.json',import.meta.url)));
test('Archived staging and spending trial verifies the original input, witness, exact fee and change',()=>{
  const recorded=report();
  verifyStage(recorded);
  assert.equal(recorded.incomingSats,recorded.returnedSats+recorded.feeSats+recorded.changeSats);
  for(const edit of [{inputTxid:recorded.spendTxid},{witnessBytes:[1952,3309]},{heights:[101,102,102]},
    {changeSats:recorded.changeSats-1},{returnedSats:recorded.returnedSats+1},{feeSats:recorded.feeSats+1},
    {sameInputSpent:false},{secondUnpaid:false},{locked:false},{reservations:1},{requests:1}])
    assert.throws(()=>verifyStage({...recorded,...edit}));
});

test('Staging evidence rejects missing isolation, cancellation, cleanup and unexpected fields',()=>{
  const recorded=report();
  for(const field of ['wrongPinLeftEmpty','p2pBinaryRefused','existingRefused','cancelledBeforeCopy',
    'rehearsalCleaned','originalNodeUnchanged','sourceUnchanged','restoredFromCopy','disconnected','level4','cleanShutdown'])
    assert.throws(()=>verifyStage({...recorded,[field]:false}));
  assert.throws(()=>verifyStage({...recorded,extra:'unexpected'}));
});
