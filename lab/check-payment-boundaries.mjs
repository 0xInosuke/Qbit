// Exercise real input selection, change exhaustion and a same-txid fee-rate
// change. All key generation and payments happen in a disposable offline lab.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {start} from '../core/test-core.mjs';
import {quiet} from '../wallet/server.mjs';

const cli=fileURLToPath(new URL('../core/wallet-cli.mjs',import.meta.url));
const hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const sats=x=>Math.round(x*100_000_000);
const hex=/^[a-f0-9]{64}$/;
let step='setup';

export function verifyBoundaries(report,binarySha256) {
  const {node,completedUTC,inputs,txid}=report;
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  assert.match(node,/^v24\.\d+\.\d+$/);
  assert.equal(inputs.length,2);
  for(const id of [binarySha256,...inputs,txid]) assert.match(id,hex);
  assert.equal(new Set([binarySha256,...inputs,txid]).size,4);
  assert.deepEqual(report,{result:'pass',node,completedUTC,binarySha256,inputs,txid,
    height:103,reserves:[15,0,15,14],ratePair:[30,31],sameTxidFeeSats:43772,
    sameTxidDifferentApproval:true,changedRateRejected:true,exhaustionRejected:true,
    changeAfterRefillRejected:true,emptyPoolBeforePay:true,
    totalSats:10000000000,paymentSats:7000000000,feeSats:5626,changeSats:2999994374,
    vsize:2813,witnessBytes:[[3309,1952],[3309,1952]],minedMatchesReview:true,
    locked:true,disconnected:true,level4:true,cleanShutdown:true});
}

async function lab(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(s=>/--use[-_]env[-_]proxy/.test(s)));
  const binarySha256=hash(binary);
  const root=mkdtempSync(join(tmpdir(),'qbit-boundary-'));
  let daemon;
  try {
    daemon=await start(binary,root);
    const {rpc,port}=daemon;
    const pass=randomBytes(32).toString('hex');
    const wallet=rpc.wallet('sender');
    const run=(command,...params)=>{
      const child=spawnSync(process.execPath,[cli,'--datadir',root,'--rpcport',String(port),
        command,'sender',...params],{input:command==='pay'?pass+'\n':'',encoding:'utf8',timeout:60000});
      assert.equal(child.status,0);
      for (const secret of [pass,'__cookie__']) assert.ok(!(child.stderr+child.stdout).includes(secret));
      return JSON.parse(child.stdout);
    };
    const unlock=async fn=>{
      await wallet('walletpassphrase',pass,60);
      try {return await fn();} finally {await wallet('walletlock');}
    };
    const available=async()=>{
      const funds=await wallet('getqbitbalance');
      assert.equal(funds.wallet_locked,true);
      assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
      return funds.reserve;
    };
    step='mature rewards';
    await rpc('createwallet','sender',false,true,pass,false,true,false);
    const source=await unlock(()=>wallet('getnewqbitaddress'));
    const {address:recipient}=await rpc('decodescript','5220'+randomBytes(32).toString('hex'));
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    await rpc('generatetoaddress',2,source);
    await rpc('generatetoaddress',100,miner);
    await rpc('syncwithvalidationinterfacequeue');
    assert.equal((await wallet('getqbitbalance')).spendable,100);
    const reserves=[await available()];
    const args=[recipient,'70','2'];
    const before=run('review',...args);
    assert.equal(before.inputs,2);
    step='exhausted change pool';
    await unlock(async()=>{
      for(let i=0;i<15;i++) await wallet('getnewqbitaddress');
    });
    reserves.push(await available());
    await assert.rejects(wallet('reviewqbit',recipient,'70',2),err=>err.code===-4);
    assert.equal(await available(),0);
    step='fee rate changed with identical outputs';
    // Either rate leaves less than dust after the extra output fee. Both
    // plans therefore pay the same absolute fee and have the same txid.
    const exact='49.99956228';
    const a=run('review',recipient,exact,'30'), b=run('review',recipient,exact,'31');
    assert.equal(a.change,0);
    assert.notEqual(a.review_id,b.review_id);
    assert.deepEqual({...a,review_id:b.review_id,fee_rate:31},b);
    await unlock(()=>assert.rejects(wallet('reviewqbit',recipient,exact,31,a.review_id),err=>err.code===-8));
    assert.equal(await available(),0);
    step='new change batch';
    await unlock(()=>wallet('getnewqbitaddress'));
    reserves.push(await available());
    const reviewed=run('review',...args);
    assert.deepEqual(before.coins,reviewed.coins);
    assert.equal(before.tip,reviewed.tip);
    assert.notEqual(before.change_address,reviewed.change_address);
    assert.notEqual(before.txid,reviewed.txid);
    assert.notEqual(before.review_id,reviewed.review_id);
    await unlock(()=>assert.rejects(wallet('reviewqbit',recipient,'70',2,before.review_id),err=>err.code===-8));
    assert.equal(await available(),15);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    step='confirm two inputs';
    assert.deepEqual(run('pay',...args,reviewed.review_id,'--confirm'),{...reviewed,sent:true});
    reserves.push(await available());
    assert.deepEqual(await rpc('getrawmempool'),[reviewed.txid]);
    const [block]=await rpc('generatetoaddress',1,miner);
    await rpc('syncwithvalidationinterfacequeue');
    const tx=await rpc('getrawtransaction',reviewed.txid,true,block);
    assert.equal(tx.txid,reviewed.txid);
    assert.equal(tx.vsize,reviewed.vsize);
    assert.deepEqual(tx.vin.map(i=>[i.txid,i.vout]),reviewed.coins.map(i=>[i.txid,i.vout]));
    assert.deepEqual(tx.vout.map(o=>[o.scriptPubKey.address,sats(o.value)]),
      [[recipient,7000000000],[reviewed.change_address,sats(reviewed.change)]]);
    assert.equal((await wallet('getqbitbalance')).spendable,reviewed.change);
    assert.deepEqual(await rpc('getpeerinfo'),[]);
    assert.equal((await rpc('getnetworkinfo')).networkactive,false);
    assert.equal(await rpc('verifychain',4,0),true);
    const height=await rpc('getblockcount');
    assert.equal(await daemon.shutdown(),0);
    daemon=undefined;
    const report={result:'pass',node:process.version,completedUTC:new Date().toISOString(),binarySha256,
      inputs:tx.vin.map(i=>i.txid),txid:tx.txid,height,reserves,ratePair:[a.fee_rate,b.fee_rate],
      sameTxidFeeSats:sats(b.fee),sameTxidDifferentApproval:true,changedRateRejected:true,
      exhaustionRejected:true,changeAfterRefillRejected:true,emptyPoolBeforePay:true,
      totalSats:reviewed.coins.reduce((sum,c)=>sum+sats(c.amount),0),paymentSats:sats(reviewed.amount),
      feeSats:sats(reviewed.fee),changeSats:sats(reviewed.change),vsize:tx.vsize,
      witnessBytes:tx.vin.map(i=>i.txinwitness.map(x=>x.length/2)),minedMatchesReview:true,
      locked:true,disconnected:true,level4:true,cleanShutdown:true};
    verifyBoundaries(report,hash(binary));
    return report;
  } finally {
    try { if(daemon) await daemon.shutdown(); }
    finally {rmSync(root,{recursive:true,force:true});}
  }
}

if(import.meta.main) {
  try {
    assert.equal(process.argv.length,3);
    console.log(JSON.stringify(await lab(resolve(process.argv[2])),null,2));
  } catch(error) {
    const line=error.stack?.match(/check-payment-boundaries\.mjs:(\d+):/)?.[1]??'unknown';
    console.error('Payment boundary check failed during '+step+' at line '+line);
    process.exitCode=1;
  }
}
