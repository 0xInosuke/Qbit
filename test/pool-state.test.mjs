import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readPoolState} from '../wallet/pool-state.mjs';
import {compareCurrent,rehearsalOptions} from '../wallet/rehearse.mjs';
import {stagingOptions} from '../wallet/stage-restore.mjs';

const name='bob',genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const row=n=>({desc:'raw(5220'+n.toString(16).padStart(64,'0')+')#qqqqqqqq',timestamp:1700000000,active:false});
const rows=n=>Array.from({length:n},(_,i)=>row(i+1));

function reader(edit=()=>{},size=16) {
  const calls=[];
  async function wallet(method,...args) {
    const reply={
      getwalletinfo:{walletname:name,descriptors:true,private_keys_enabled:true,blank:true,
        external_signer:false,scanning:false,unlocked_until:0},
      listdescriptors:{wallet_name:name,descriptors:rows(size)},
      getqbitbalance:{reserve:14,wallet_locked:true},
      listreceivedbyaddress:[],
    }[method];
    assert.ok(reply);
    assert.deepEqual(args,method==='listdescriptors'?[false]:method==='listreceivedbyaddress'?[0,true,true]:[]);
    calls.push(method);
    edit(method,reply,calls.filter(x=>x===method).length);
    return reply;
  }
  return wallet;
}

test('Locked inventory comparison ignores order, timestamps and balance but detects a changed program',async()=>{
  const state=await readPoolState(reader(),name);
  assert.deepEqual(Object.keys(state),['size','reserve','digest']);
  assert.equal(state.size,16);
  assert.equal(state.reserve,14);
  assert.match(state.digest,/^[0-9a-f]{64}$/);
  assert.deepEqual(await readPoolState(reader((method,value,iteration)=>{
    if(method==='listdescriptors' && iteration===2) {
      value.descriptors.reverse();
      value.descriptors[0].timestamp++;
    }
    if(method==='getqbitbalance') value.spendable=iteration;
  })),state);
  const different=await readPoolState(reader((method,value)=>{
    if(method==='listdescriptors') value.descriptors[0]=row(100);
  }));
  assert.notEqual(different.digest,state.digest);
});

test('Equal remaining counts do not mask a refill, and identical descriptors do not mask change',async()=>{
  const state=await readPoolState(reader());
  const refilled=await readPoolState(reader(undefined,32));
  assert.equal(refilled.reserve,state.reserve);
  assert.notEqual(refilled.digest,state.digest);
  const paid=await readPoolState(reader((m,v)=>{if(m==='getqbitbalance') v.reserve--;}));
  assert.equal(paid.digest,state.digest);
  assert.equal(paid.reserve,13);
});

test('Require a matching locked encrypted blank wallet throughout each comparison',async()=>{
  await assert.rejects(readPoolState(reader(),'other'));
  for(const override of [{private_keys_enabled:false},{scanning:{}},{walletname:'another'},
    {descriptors:false},{external_signer:true},{unlocked_until:1},{blank:false}]) {
    await assert.rejects(readPoolState(reader((m,v,i)=>{
      if(m==='getwalletinfo' && i===2) Object.assign(v,override);
    }),name));
  }
  await assert.rejects(readPoolState(reader((m,v)=>{if(m==='listdescriptors') v.wallet_name='other';})));
  await assert.rejects(readPoolState(reader((m,v)=>{if(m==='getqbitbalance') v.wallet_locked=false;})));
});

test('Refuse incomplete batches, duplicate scripts and malformed or unexpected descriptors',async()=>{
  for(const size of [0,1,15,17,10016]) await assert.rejects(readPoolState(reader(undefined,size)));
  for(const patch of [{active:true},{timestamp:-1},{internal:false},{desc:'raw(00)#qqqqqqqq'},
    {desc:row(2).desc},{desc:row(2).desc.replace('qqqqqqqq','pppppppp')},
    {desc:row(3).desc.replace('5220','5120')},{desc:row(1).desc+'\n'},
    {desc:row(1).desc.slice(0,-1)+'i'},{desc:null}]) {
    await assert.rejects(readPoolState(reader((m,v)=>{
      if(m==='listdescriptors') Object.assign(v.descriptors[0],patch);
    })));
  }
});

test('Read both boundaries of the reserve range and refuse invalid values',async()=>{
  const withReserve=value=>reader((m,v)=>{if(m==='getqbitbalance') v.reserve=value;});
  for (const value of [0,15]) assert.equal((await readPoolState(withReserve(value))).reserve,value);
  for (const value of [-1,16,1.5,NaN,'14',undefined]) await assert.rejects(readPoolState(withReserve(value)));
});

test('An inventory change during a read fails even if the reserve is unchanged',async()=>{
  for(const method of ['listdescriptors','getqbitbalance']) {
    await assert.rejects(readPoolState(reader((m,v,i)=>{
      if(m===method && i===2) {
        if(method==='listdescriptors') v.descriptors[1]=row(90);
        else v.reserve--;
      }
    })));
  }
});

test('A connected or different chain fails before the wallet is inspected and after any network change',async t=>{
  const datadir=mkdtempSync(join(tmpdir(),'qbit-compare-'));
  t.after(()=>rmSync(datadir,{recursive:true,force:true}));
  const baseline={getnetworkinfo:{connections:0,version:320100,networkactive:false},
    getblockchaininfo:{chain:'regtest'},getblockhash:genesis,getpeerinfo:[]};
  const run=(overrides,previous,after=false)=>{
    let checks=0;
    const rpc=async(method,...args)=>{
      assert.deepEqual(args,method==='getblockhash'?[0]:[]);
      if(method==='getnetworkinfo') checks++;
      return (after && checks===1?baseline:{...baseline,...overrides})[method];
    };
    return compareCurrent({rpc,wallet:reader()},{datadir,name},{requests:[]},previous);
  };
  const previous=await run({});
  for(const bad of [{getblockhash:'a'.repeat(64)},{getblockchaininfo:{chain:'main'}},{getpeerinfo:[{}]},
    {getnetworkinfo:{...baseline.getnetworkinfo,connections:1}},
    {getnetworkinfo:{...baseline.getnetworkinfo,networkactive:true}},
    {getnetworkinfo:{...baseline.getnetworkinfo,version:310000}}]) {
    await assert.rejects(run(bad,previous));
    await assert.rejects(run(bad,previous,true));
  }
  await assert.rejects(run({},{...previous,reserve:13}));
  await assert.rejects(run({},{...previous,digest:'0'.repeat(64)}));
});

test('Wallet comparison requires explicit current directory, wallet and canonical loopback port together',t=>{
  const out=mkdtempSync(join(tmpdir(),'qbit-compare-options-'));
  t.after(()=>rmSync(out,{recursive:true,force:true}));
  const base=['--binary','bin/qbitd-lab','--set','/private/set','--fingerprint','ab'.repeat(32)];
  const current=['--current','/private/live'],w=['--wallet',name],p=['--rpcport','18443'];
  const valid=[...base,...current,...w,...p];
  assert.deepEqual(rehearsalOptions(valid).live,{name,port:18443,datadir:'/private/live'});
  assert.deepEqual(rehearsalOptions(stagingOptions([...valid,'--into',out]).rehearsalArgs),rehearsalOptions(valid));
  assert.equal(rehearsalOptions([...base,...current]).live,undefined);
  for(const parts of [[...current,...w],[...current,...p],[...w,...p],[...current,...w,...p,...w],
    [...current,...p,...p,...w],...['','bob/other','-bob','a'.repeat(49),'..','b b'].map(x=>[...current,...p,'--wallet',x]),
    ...['0','-1','018443','1.1','65536','1e4','65535 ','http://example.org'].map(x=>[...current,...w,'--rpcport',x])]) {
    assert.throws(()=>rehearsalOptions([...base,...parts]));
    assert.throws(()=>stagingOptions([...base,...parts,'--into',out]));
  }
});
