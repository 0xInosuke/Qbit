import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,readdirSync,lstatSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {newRequest,pinRequest,readRequests,requestAmount} from '../wallet/requests.mjs';
import {lookup} from '../wallet/reservations.mjs';
import {checkDestination,saveBackup} from '../wallet/request-backup.mjs';
import {options} from '../wallet/server.mjs';
import {verifyChange} from '../lab/check-request-change.mjs';

const address='qbcrt1z'+'q'.repeat(58);
const other='qbcrt1z'+'p'.repeat(58);
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'qbit-requests-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const info={walletname:'bob',private_keys_enabled:true,blank:true,descriptors:true,scanning:false,unlocked_until:99};
  const program='ef'.repeat(32);
  const target={address,ismine:true,ischange:false,iswatchonly:false,iswitness:true,
    witness_version:2,witness_program:program,scriptPubKey:'5220'+program,labels:[]};
  const entries=[];
  const calls=[];
  async function wallet(method,...params) {
    calls.push(method);
    switch (method) {
      case 'getwalletinfo': return {...info};
      case 'getaddressinfo': return structuredClone(target);
      case 'getnewqbitaddress':
        target.labels=[params[0]];
        entries.push({address,label:params[0],amount:0,confirmations:0,txids:[]});
        return address;
      case 'listreceivedbyaddress': return structuredClone(entries);
      default: throw new Error('Unexpected method');
    }
  }
  return {root,wallet,info,target,entries,calls};
}

test('Request amounts use exact decimal input from one satoshi through the money limit',()=>{
  assert.equal(requestAmount('0.00000001'),1);
  assert.equal(requestAmount('20999999.99999999'),2_099_999_999_999_999);
  assert.equal(requestAmount('21000000.0'),2_100_000_000_000_000);
  assert.equal(requestAmount('2.50000000'),250000000);
  for (const arg of ['0','0.00000000','01','1.','21000000.00000001','2e4','+2','-0.1',' 2',2,'2\n','2.000000000'])
    assert.throws(()=>requestAmount(arg));
});

test('A saved receiving address excludes browser selectors, manual amounts and repeated arguments',()=>{
  const args=['--datadir','/example','--wallet','bob','--rpcport','18443','--request',address];
  assert.deepEqual(options(args).receive,{address});
  for (const extra of [['--amount','1'],['--receive',other],['--request',other],['--request',address]])
    assert.throws(()=>options([...args,...extra]));
  assert.throws(()=>options([...args.slice(0,-1),'bad']));
  assert.throws(()=>options(['--binary','qbitd-lab','--request',address],true));
});

test('Requests persist independently of wallet name and carry no label or identifier to the viewer',async t=>{
  const {root,wallet,info}=setup(t);
  const record=await newRequest(wallet,root,1);
  assert.deepEqual(lookup(root,address),record);
  await assert.rejects(readRequests(wallet,root));
  info.walletname='renamed';
  info.unlocked_until=0;
  assert.deepEqual(await readRequests(wallet,root),[record]);
  const channel=pinRequest(wallet,root,{address});
  assert.deepEqual(channel.receive,{address,expectedSats:1});
  assert.throws(()=>pinRequest(wallet,root,{address,expectedSats:2}));
  assert.throws(()=>pinRequest(wallet,root,{address:other}));
  await channel.wallet('getaddressinfo',address);
  await assert.rejects(channel.wallet('getaddressinfo',other));
});

test('A stale key pool without a label cannot advance the cursor to an unpaid address',async t=>{
  const {root,wallet,info,target,entries,calls}=setup(t);
  const record=await newRequest(wallet,root,125);
  entries.length=0;
  target.labels=[];
  calls.length=0;
  await assert.rejects(newRequest(wallet,root,256));
  assert.ok(!calls.includes('getnewqbitaddress'));
  info.unlocked_until=0;
  await assert.rejects(readRequests(wallet,root));
  assert.deepEqual(lookup(root,address),record);
  target.ismine=false;
  assert.deepEqual(await readRequests(wallet,root),[]);
});

test('Pinned reads fail when the receiving label, local book or encrypted wallet changes',async t=>{
  const {root,wallet,info,target,entries}=setup(t);
  await newRequest(wallet,root,7);
  info.unlocked_until=0;
  const view=pinRequest(wallet,root,{address});
  target.labels=['incorrect'];
  await assert.rejects(readRequests(wallet,root));
  await assert.rejects(view.wallet('getaddressinfo',address));
  target.labels=[entries[0].label];
  info.scanning=true;
  await assert.rejects(readRequests(wallet,root));
  info.scanning=false;
  rmSync(join(root,'qbit-requests'),{recursive:true});
  await assert.rejects(readRequests(wallet,root));
  await assert.rejects(view.wallet('getaddressinfo',address));
  await assert.rejects(pinRequest(wallet,root,{address,expectedSats:7}).wallet('getaddressinfo',address));
});

test('Issuance refuses pre-existing activity, foreign destinations, watch-only or change outputs',async t=>{
  for (const bad of [{ismine:false},{iswatchonly:true},{ischange:true},{witness_version:1},{scriptPubKey:'00'},{}]) {
    const {root,wallet,target,entries}=setup(t);
    Object.assign(target,bad);
    await assert.rejects(newRequest(async(...args)=>{
      const reply=await wallet(...args);
      if (!Object.keys(bad).length && args[0]==='getnewqbitaddress') entries[0].txids.push('11'.repeat(32));
      return reply;
    },root,99));
    assert.equal(lookup(root,address),null);
  }
});

test('Backing up a request never overwrites a file that appears during the RPC',async t=>{
  const {root}=setup(t);
  const file=join(root,'receiver.dat');
  await assert.rejects(saveBackup(async(method,dest)=>{
    assert.equal(method,'backupwallet');
    writeFileSync(dest,'sample',{mode:0o600});
    writeFileSync(file,'preserve',{mode:0o600});
  },file));
  assert.equal(readFileSync(file,'utf8'),'preserve');
  assert.deepEqual(readdirSync(root),['receiver.dat']);
  assert.throws(()=>checkDestination(file));
  assert.throws(()=>checkDestination('relative.dat'));
});

test('Backup staging requires a private regular file and cleans up on failure',async t=>{
  const {root}=setup(t);
  const file=join(root,'receiver.dat');
  for (const action of [dest=>symlinkSync(file,dest),dest=>writeFileSync(dest,''),()=>{throw new Error('interrupted')}]) {
    await assert.rejects(saveBackup(async(_,dest)=>action(dest),file));
    assert.deepEqual(readdirSync(root),[]);
  }
  await saveBackup(async(_,dest)=>writeFileSync(dest,'example',{mode:0o600}),file);
  assert.equal(readFileSync(file,'utf8'),'example');
  assert.equal(lstatSync(file).nlink,1);
});

test('Archived change protection proves stale rejection and distinct confirmed change',()=>{
  const report=JSON.parse(readFileSync(new URL('../evidence/v0.11-dev.3/change.json',import.meta.url)));
  verifyChange(report);
  assert.equal(report.paymentSats+report.feeSats+report.changeSats,5000000000);
  for (const field of ['oldPreviewBlocked','oldSendBlocked','oldCursorUnchanged','oldPoolEmpty','distinctChange','requestStillUnpaid'])
    assert.throws(()=>verifyChange({...report,[field]:false}));
  assert.throws(()=>verifyChange({...report,changeSats:report.changeSats+1}));
});
