import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {options} from '../core/wallet-cli.mjs';
import {readPaymentReview} from '../wallet/payment-review.mjs';
import {reserve} from '../wallet/reservations.mjs';

const cli=fileURLToPath(new URL('../core/wallet-cli.mjs',import.meta.url));
const recipient='qbcrt1z'+'q'.repeat(58),change='qbcrt1z'+'p'.repeat(58);
const genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const tip='bb'.repeat(32),other='cc'.repeat(32);
const reviewArgs=['review','alice',recipient,'2.5','2'];
// Independently serialized version-2 transactions and approval digests.
// The RPC fixture maps two synthetic addresses to fixed public scripts.
const one={
  review_id:'9ec6ea6c75aba59d1e6a11e35b21bf7874b6b975b3049ecc40dbcd53d9b0445d',
  txid:'d17c668e742d804acb5f2e9ac10f3266961a5c79631718db2e08ace85196afce',
  tip,recipient,amount:2.5,fee_rate:2,fee:0.0000291,change:4.49997090,change_address:change,
  inputs:1,vsize:1455,coins:[{txid:'2a'.repeat(32),vout:2,amount:7}],sent:false
};
const two={...one,
  review_id:'4b757eae5e430381fb475b9db92ce7c04749b83a456fef3e6556492b1210ecd3',
  txid:'e5bdfc3c15d7d3fd105fbfe62038605115b8eae6e02513da6a750f5a76e3261c',
  amount:9.5,inputs:2,vsize:2813,fee:0.00005626,change:3.49994374,
  coins:[...one.coins,{txid:'2b'.repeat(32),vout:3,amount:6}]
};
const noChange={...one,change:0,change_address:'',vsize:1412,fee:0.00002824,amount:6.99997176,
  review_id:'89b2b7f3ee2ee5071c223d7f0423652e181ce0b7326a496637123aff0f53a781',
  txid:'1327ea890e237df015f212f3c9b98afb43c0746675a6a5223320858930037742'};
const payArgs=['pay',...reviewArgs.slice(1),one.review_id,'--confirm'];

function privateRoot(t) {
  const root=mkdtempSync(join(tmpdir(),'qbit-pay-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function fixture(row=one) {
  let locked=true;
  const handlers={
    getblockchaininfo:()=>({chain:'regtest'}),
    getnetworkinfo:()=>({networkactive:false,connections:0}),
    getblockhash:()=>genesis,
    help:method=>method+' ...',
    getwalletinfo:()=>({walletname:'alice',private_keys_enabled:true,blank:true,descriptors:true,
      scanning:false,unlocked_until:locked?0:60}),
    listreceivedbyaddress:()=>[],
    getbestblockhash:()=>tip,
    validateaddress:address=>({isvalid:true,address,iswitness:true,witness_version:2,
      witness_program:'11'.repeat(32),scriptPubKey:'5220'+'11'.repeat(32)}),
    getaddressinfo:address=>({ismine:true,iswatchonly:false,labels:[],address,iswitness:true,witness_version:2,
      witness_program:'22'.repeat(32),scriptPubKey:'5220'+'22'.repeat(32)}),
    reviewqbit:(_address,_amount,_rate,id)=>id?{...row,sent:true}:row,
    gettxout:(txid,vout)=>({bestblock:tip,confirmations:1,value:row.coins.find(c=>c.txid===txid && c.vout===vout)?.amount,
      scriptPubKey:{hex:'5220'+'33'.repeat(32)}}),
    walletpassphrase:()=>{ locked=false; return null; },
    walletlock:()=>{ locked=true; return null; }
  };
  const rpc=async(method,...args)=>handlers[method](...args);
  return {handlers,rpc,read:(datadir,amount=row.amount,name='alice')=>
    readPaymentReview(rpc,rpc,{name,datadir,args:[recipient,String(amount),2]})};
}

test('Review and pay require a single explicit approval only for pay and exact decimal amounts',t=>{
  const dir=privateRoot(t);
  const parse=argv=>options(['--datadir',dir,...argv]);
  assert.deepEqual(parse(reviewArgs).args,[recipient,'2.5',2]);
  assert.deepEqual(parse(payArgs).args,[recipient,'2.5',2,one.review_id]);
  for(const extra of [['--datadir',dir],['--rpcport','1234','--rpcport','1234'],['--confirm']]) {
    assert.throws(()=>parse([...reviewArgs,...extra]));
    assert.throws(()=>parse([...payArgs,...extra]));
  }
  assert.throws(()=>parse(payArgs.slice(0,-1)));
  for(const id of [other.toUpperCase(),other.slice(1),other+'a','0','']) {
    assert.throws(()=>parse([...payArgs.slice(0,-2),id,'--confirm']));
  }
  for(const amount of ['0','0.000000001','02.5',' 2','2e1','1.','+2','21000000.00000001'])
    assert.throws(()=>parse([...reviewArgs.slice(0,3),amount,'2']));
  for(const rate of ['0','02','2.5','2147483648']) assert.throws(()=>parse([...reviewArgs.slice(0,4),rate]));
});

test('Compute exact native transaction and approval digests for one or two inputs and no change',async t=>{
  const dir=privateRoot(t);
  for(const row of [one,two,noChange]) assert.deepEqual(await fixture(row).read(dir),row);
  await assert.rejects(fixture().read(dir,one.amount,'bob'));
  await assert.rejects(fixture().read(dir,'2.50000001'));
});

test('A dust remainder may be folded into the fee only below the change threshold',async t=>{
  const dir=privateRoot(t);
  const dust={...noChange,amount:6.99996761,fee:0.00003239,
    review_id:'3a6c875cb9eb7d3ff01cf5d4cd3ffb512e5213d23711a657d76796ee8b106dcf',
    txid:'3c48536966fa197c99b2402d98ecd2081d16ee1cd6243c6a8467de027997ad63'};
  assert.deepEqual(await fixture(dust).read(dir),dust);
  const over={...noChange,amount:6.99996760,fee:0.00003240,
    review_id:'d6b975120dcd37872dba31343b745d16a12eec694d2c9efe1afdaefb894271b7',
    txid:'17a9feef8eca3647ab0c3d005b447e96bcfdaa8a947202f02b3bafb3057f1643'};
  await assert.rejects(fixture(over).read(dir));
});

test('Refuse malformed fields, non-satoshi values and unknown fields without echoing RPC data',async t=>{
  const dir=privateRoot(t);
  for(const patch of [{tip:other},{sent:true},{review_id:other},{txid:other},{recipient:change},{fee_rate:1},
    {amount:'2.5'},{change:one.change-1e-9},{fee:one.fee+1e-8},{change_address:''},
    {change_address:recipient},{inputs:0},{vsize:1456},{coins:null},{extra:'untrusted'},
    ...[{vout:-1},{vout:1.1},{vout:0xffffffff},{amount:6.99},{amount:NaN},{txid:other},{extra:'untrusted'}]
      .map(fields=>({coins:[{...one.coins[0],...fields}]}))]) {
    await assert.rejects(fixture({...one,...patch}).read(dir,2.5),{message:'Payment review could not be verified'});
  }
  await assert.rejects(fixture({...two,coins:[...two.coins].reverse()}).read(dir));
  await assert.rejects(fixture({...two,coins:[one.coins[0],one.coins[0]]}).read(dir));
});

test('Reject a changed tip, a spent or unconfirmed outpoint and mismatched previous amounts',async t=>{
  const dir=privateRoot(t);
  for(const value of [null,{bestblock:other},{confirmations:0},{value:7.00000001},{scriptPubKey:{hex:'00'}}]) {
    const f=fixture(),previous=f.handlers.gettxout;
    f.handlers.gettxout=(...args)=>value===null?null:{...previous(...args),...value};
    await assert.rejects(f.read(dir));
  }
  const f=fixture();
  let n=0;
  f.handlers.getbestblockhash=()=>++n===1?tip:other;
  await assert.rejects(f.read(dir));
});

test('Refuse a substituted destination script, unknown change or a change address reserved during review',async t=>{
  const dir=privateRoot(t);
  for(const [method,patch] of [['validateaddress',{address:change}],['validateaddress',{isvalid:false}],
    ['validateaddress',{witness_program:'44'.repeat(32),scriptPubKey:'5220'+'44'.repeat(32)}],
    ['getaddressinfo',{ismine:false}],['getaddressinfo',{iswatchonly:true}],['getaddressinfo',{labels:['used']}],
    ['getaddressinfo',{witness_version:1}]]) {
    const f=fixture(),original=f.handlers[method];
    f.handlers[method]=(...args)=>({...original(...args),...patch});
    await assert.rejects(f.read(dir));
  }
  const f=fixture();
  f.handlers.reviewqbit=()=>{
    reserve(dir,{address:change,id:'ab'.repeat(16),expectedSats:50});
    return one;
  };
  await assert.rejects(f.read(dir));
});

async function terminal(t) {
  const dir=privateRoot(t),{handlers,rpc}=fixture(),calls=[];
  const secret=randomBytes(24).toString('hex');
  mkdirSync(join(dir,'regtest'),{mode:0o700});
  writeFileSync(join(dir,'regtest','.cookie'),'__cookie__:'+randomBytes(32).toString('hex'),{mode:0o600});
  const server=createServer(async(req,res)=>{
    const parts=[];
    for await (const part of req) parts.push(part);
    const {method,params,id}=JSON.parse(Buffer.concat(parts));
    calls.push(method);
    try {
      const result=await rpc(method,...params);
      res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
    } catch {
      res.end(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32601,message:'Unexpected '+secret}}));
    }
  });
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  function run(args,expect=1) {
    const common=['--datadir',dir,'--rpcport',String(server.address().port)];
    return new Promise((resolve,reject)=>{
      const proc=execFile(process.execPath,[cli,...common,...args],{timeout:20_000},(error,stdout,stderr)=>{
        try {
          assert.ok(!(stdout+stderr).includes(secret));
          assert.equal(error?.code??0,expect);
          if (expect) assert.equal(stdout,'');
          else assert.equal(stderr,'');
          resolve(expect?stderr:JSON.parse(stdout));
        } catch(e) {reject(e);}
      });
      proc.stdin.end(secret+'\n');
    });
  }
  return {run,calls,handlers};
}

test('Terminal review stays locked and a wrong approval is refused before unlock',async t=>{
  const {run,calls}=await terminal(t);
  assert.deepEqual(await run(reviewArgs,0),one);
  assert.match(await run([...payArgs.slice(0,-2),other,'--confirm']),/review changed/);
  assert.equal(calls.filter(m=>m==='reviewqbit').length,2);
  assert.ok(!calls.includes('walletpassphrase') && !calls.includes('sendqbit'));
});

test('Terminal refuses an unsupported node or changed preflight without unlocking or falling back',async t=>{
  const {run,calls,handlers}=await terminal(t);
  const help=handlers.help;
  handlers.help=method=>method==='reviewqbit'?'unknown':help(method);
  await run(payArgs);
  assert.ok(!calls.includes('reviewqbit'));
  handlers.help=help;
  let n=0;
  handlers.reviewqbit=()=>++n===1?one:{...one,tip:other};
  await run(payArgs);
  assert.equal(n,2);
  assert.ok(!calls.includes('walletpassphrase') && !calls.includes('sendqbit'));
});

test('Terminal pays the exact reviewed transaction once and relocks immediately',async t=>{
  const {run,calls}=await terminal(t);
  assert.deepEqual(await run(payArgs,0),{...one,sent:true});
  assert.deepEqual(calls.filter(m=>['reviewqbit','walletpassphrase','walletlock','sendqbit'].includes(m)),
    ['reviewqbit','reviewqbit','walletpassphrase','reviewqbit','walletlock']);
});

test('Terminal relocks and warns about ambiguous submission without repeating a pay attempt',async t=>{
  const {run,calls,handlers}=await terminal(t);
  let attempts=0;
  handlers.reviewqbit=(...args)=>{
    if(args.length===3) return one;
    attempts++;
    if(attempts===1) return {...one,sent:true,txid:other};
    throw new Error();
  };
  for(const n of [1,2]) {
    assert.match(await run(payArgs),/status uncertain/);
    assert.equal(attempts,n);
    assert.equal(calls.at(-1),'walletlock');
  }
});
