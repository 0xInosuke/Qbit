// End-to-end payment authorization on two isolated regtest nodes, one at a time.
// The report keeps transaction and block identities, never a review ID or address.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {start} from '../core/test-core.mjs';
import {quiet} from '../wallet/server.mjs';

const cli=fileURLToPath(new URL('../core/wallet-cli.mjs',import.meta.url));
const legacySha256=JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256;
const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const hex=/^[0-9a-f]{64}$/;
const sats=value=>Math.round(value*100_000_000);
const exact='49.99997176';
const rpcArgs=([address,amount,rate])=>[address,amount,Number(rate)];
let phase='startup';

export function verifyPayment(report,expectedBinarySha256) {
  const {completedUTC,node,tipBefore,tipAfter,conflictInputTxid,inputTxid,conflictTxid,txid}=report;
  assert.match(node,/^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  const ids=[tipBefore,tipAfter,conflictInputTxid,inputTxid,conflictTxid,txid,expectedBinarySha256,legacySha256];
  for (const id of ids) assert.match(id,hex);
  assert.equal(new Set(ids).size,ids.length);
  assert.deepEqual(report,{
    result:'pass',completedUTC,node,binarySha256:expectedBinarySha256,legacySha256,
    heights:[102,101,102,103],tipBefore,tipAfter,conflictInputTxid,inputTxid,conflictTxid,txid,
    reserve:[15,15,15,14],inputSats:5_000_000_000,feeRate:2,
    conflictPaymentSats:4_999_997_176,conflictFeeSats:2824,conflictChangeSats:0,conflictVsize:1412,
    paymentSats:250_000_000,feeSats:2910,changeSats:4_749_997_090,vsize:1455,
    witnessBytes:[3309,1952],lockedReview:true,cancelledWithoutChange:true,
    missingConfirmationRefused:true,wrongIdRefused:true,recipientRefused:true,
    amountRefused:true,rateRefused:true,sameHeightReorgRefused:true,sameTipConflictRefused:true,
    directStaleRefused:true,replayRefused:true,legacySendRefused:true,oldDaemonRefused:true,
    signedMatchesReview:true,minedBoth:true,relocked:true,disconnected:true,level4:true,cleanShutdown:true
  });
}

function client(data,port,pass) {
  return (command,name,args=[],refuse=false)=>{
    const input=['create','new','pay','send'].includes(command)?pass[name]+'\n':'';
    const child=spawnSync(process.execPath,[cli,'--datadir',data,'--rpcport',String(port),command,name,...args],
      {input,encoding:'utf8',timeout:60_000});
    assert.equal(child.status,refuse?1:0);
    for(const secret of [...Object.values(pass),'__cookie__'])
      assert.ok(!(child.stderr+child.stdout).includes(secret));
    if (!refuse) return JSON.parse(child.stdout);
    assert.equal(child.stdout,'');
    assert.ok(child.stderr.trim().length>0);
  };
}

async function isolated(rpc) {
  const net=await rpc('getnetworkinfo');
  assert.equal(net.networkactive,false);
  assert.equal(net.connections,0);
  assert.deepEqual(await rpc('getpeerinfo'),[]);
  assert.equal((await rpc('getblockchaininfo')).chain,'regtest');
}

async function trial(binary,legacy) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(s=>/--use[-_]env[-_]proxy/.test(s)));
  assert.equal(digest(legacy),legacySha256);
  const binarySha256=digest(binary);
  assert.notEqual(binarySha256,legacySha256);
  const root=mkdtempSync(join(tmpdir(),'qbit-payment-review-'));
  let node;
  try {
    async function open(file,label) {
      const data=join(root,label);
      mkdirSync(data,{mode:0o700});
      node=await start(file,data);
      const {rpc,port}=node;
      await isolated(rpc);
      const pass={payer:randomBytes(32).toString('hex'),receiver:randomBytes(32).toString('hex')};
      const call=client(data,port,pass);
      for(const name of Object.keys(pass)) call('create',name);
      const source=call('new','payer').address;
      const recipient=call('new','receiver').address;
      assert.notEqual(source,recipient);
      await rpc('generatetoaddress',2,source);
      const miner=async()=>(await rpc('decodescript','0014'+randomBytes(20).toString('hex'))).address;
      await rpc('generatetoaddress',100,await miner());
      await rpc('syncwithvalidationinterfacequeue');
      assert.equal(call('balance','payer').spendable,100);
      return {call,rpc,miner,recipient,source,payer:rpc.wallet('payer'),unlock:async action=>{
        const wallet=rpc.wallet('payer');
        await wallet('walletpassphrase',pass.payer,60);
        try { await action(); } finally { await wallet('walletlock'); }
      }};
    }
    async function close() {
      await isolated(node.rpc);
      assert.equal(await node.rpc('verifychain',4,0),true);
      assert.equal(await node.shutdown(),0);
      node=undefined;
    }

    phase='old daemon capability refusal';
    {
      const {call,rpc,recipient,payer}=await open(legacy,'legacy');
      const args=[recipient,'2.5','2'];
      await assert.rejects(payer('reviewqbit',...rpcArgs(args)),e=>e.code===-32601);
      call('review','payer',args,true);
      call('pay','payer',[...args,'01'.repeat(32),'--confirm'],true);
      assert.deepEqual(await rpc('getrawmempool'),[]);
      const balance=call('balance','payer');
      assert.ok(balance.wallet_locked && balance.reserve===15 && balance.spendable===100);
      await close();
    }

    phase='review funding';
    const {call,rpc,miner,recipient,source,payer,unlock}=await open(binary,'review');
    const other=call('new','receiver').address;
    const args=[recipient,'2.5','2'], alternate=[other,exact,'2'];
    const heights=[await rpc('getblockcount')],reserve=[];
    const tipBefore=await rpc('getbestblockhash');
    const sync=()=>rpc('syncwithvalidationinterfacequeue');
    async function checkpoint(remaining,pool) {
      await sync();
      const balance=await payer('getqbitbalance');
      assert.equal(balance.wallet_locked,true);
      assert.equal((await payer('getwalletinfo')).unlocked_until,0);
      assert.equal(balance.reserve,remaining);
      assert.deepEqual((await rpc('getrawmempool')).sort(),[...pool].sort());
      return balance.reserve;
    }
    const quote=values=>call('review','payer',values);
    const submit=(values,id,refuse=false)=>call('pay','payer',[...values,id,'--confirm'],refuse);
    async function rejectApproval(values,id) {
      submit(values,id,true);
      // Bypass the client recheck to test the daemon while unlocked as well.
      await unlock(()=>assert.rejects(payer('reviewqbit',...rpcArgs(values),id),e=>e.code===-8));
    }
    async function pay(values,plan) {
      const signed=submit(values,plan.review_id);
      assert.deepEqual(signed,{...plan,sent:true});
      const entry=await rpc('getmempoolentry',plan.txid);
      assert.equal(entry.vsize,plan.vsize);
      assert.equal(sats(entry.fees.base),sats(plan.fee));
      return rpc('getrawtransaction',plan.txid);
    }

    phase='locked review and cancellation';
    reserve.push(await checkpoint(15,[]));
    const initial=quote(args);
    assert.match(initial.review_id,hex);
    assert.match(initial.txid,hex);
    assert.equal(initial.sent,false);
    assert.equal(initial.tip,tipBefore);
    assert.deepEqual(initial,await payer('reviewqbit',...rpcArgs(args)));
    assert.deepEqual(quote(args),initial);
    call('pay','payer',[...args,initial.review_id],true);
    await assert.rejects(payer('reviewqbit',...rpcArgs(args),initial.review_id),e=>e.code===-13);
    await checkpoint(15,[]);

    phase='approval and parameter mismatches';
    const badId=(initial.review_id.startsWith('0')?'1':'0')+initial.review_id.slice(1);
    await rejectApproval(args,badId);
    await rejectApproval([other,'2.5','2'],initial.review_id);
    await rejectApproval([recipient,'2.50000001','2'],initial.review_id);
    await rejectApproval([recipient,'2.5','3'],initial.review_id);
    await unlock(async()=>{
      await assert.rejects(payer('reviewqbit',...rpcArgs(args)),e=>e.code===-4);
      for (const dryRun of [true,false])
        await assert.rejects(payer('sendqbit',...rpcArgs(args),dryRun),e=>e.code===-8);
    });
    assert.deepEqual(quote(args),initial);
    reserve.push(await checkpoint(15,[]));

    phase='same-height replacement';
    await rpc('invalidateblock',tipBefore);
    await sync();
    heights.push(await rpc('getblockcount'));
    const [tipAfter]=await rpc('generatetoaddress',1,await miner());
    await sync();
    heights.push(await rpc('getblockcount'));
    assert.notEqual(tipAfter,tipBefore);
    assert.equal(await rpc('getbestblockhash'),tipAfter);
    const repeated=quote(args);
    assert.notEqual(repeated.review_id,initial.review_id);
    assert.deepEqual(repeated,{...initial,tip:tipAfter,review_id:repeated.review_id});
    await rejectApproval(args,initial.review_id);
    await checkpoint(15,[]);

    phase='same-tip conflict without change';
    const conflict=quote(alternate);
    assert.deepEqual(conflict.coins,repeated.coins);
    assert.equal(conflict.change_address,'');
    assert.equal(conflict.change,0);
    const conflictRaw=await pay(alternate,conflict);
    await checkpoint(15,[conflict.txid]);
    // A second equally valuable UTXO is still available. Only the input
    // changes in the replacement preview, leaving its outputs identical.
    const current=quote(args);
    assert.notEqual(current.review_id,repeated.review_id);
    assert.notEqual(current.txid,repeated.txid);
    assert.notEqual(current.coins[0].txid,repeated.coins[0].txid);
    assert.deepEqual(current,{...repeated,coins:current.coins,txid:current.txid,review_id:current.review_id});
    assert.equal(await rpc('getbestblockhash'),tipAfter);
    await rejectApproval(args,repeated.review_id);
    await rejectApproval(alternate,conflict.review_id);
    assert.deepEqual(quote(args),current);
    reserve.push(await checkpoint(15,[conflict.txid]));

    phase='exact reviewed payment';
    const raw=await pay(args,current);
    submit(args,current.review_id,true);
    reserve.push(await checkpoint(14,[conflict.txid,current.txid]));
    const [block]=await rpc('generatetoaddress',1,await miner());
    await sync();
    heights.push(await rpc('getblockcount'));
    await checkpoint(14,[]);
    const funding=new Set();
    for(const height of [1,2]) {
      const reward=(await rpc('getblock',await rpc('getblockhash',height),2)).tx[0];
      assert.equal(reward.vout[0].value,50);
      assert.equal(reward.vout[0].scriptPubKey.address,source);
      funding.add(reward.txid);
    }
    let witnessBytes;
    for(const [plan,values,bytes] of [[conflict,alternate,conflictRaw],[current,args,raw]]) {
      const tx=await rpc('getrawtransaction',plan.txid,true,block);
      assert.equal(tx.hex,bytes);
      assert.equal(tx.txid,plan.txid);
      assert.equal(tx.vsize,plan.vsize);
      assert.equal(tx.vin.length,1);
      assert.equal(plan.inputs,1);
      assert.ok(funding.delete(tx.vin[0].txid));
      assert.equal(tx.vin[0].vout,0);
      assert.deepEqual(plan.coins,[{txid:tx.vin[0].txid,vout:0,amount:50}]);
      witnessBytes=tx.vin[0].txinwitness.map(x=>x.length/2);
      assert.deepEqual(witnessBytes,[3309,1952]);
      assert.deepEqual([plan.recipient,plan.amount,plan.fee_rate],[values[0],Number(values[1]),2]);
      const outputs=[[values[0],sats(plan.amount)]];
      if (plan.change) outputs.push([plan.change_address,sats(plan.change)]);
      assert.deepEqual(tx.vout.map(o=>[o.scriptPubKey.address,sats(o.value)]),outputs);
      assert.equal(sats(plan.amount)+sats(plan.change)+sats(plan.fee),5_000_000_000);
    }
    assert.equal(funding.size,0);
    assert.notEqual(current.change_address,source);
    const info=await payer('getaddressinfo',current.change_address);
    assert.ok(info.ismine && info.ischange);
    const received=call('balance','receiver');
    assert.ok(received.wallet_locked && sats(received.spendable)===sats(conflict.amount)+sats(current.amount));
    assert.equal(sats(call('balance','payer').spendable),sats(current.change));
    phase='shutdown';
    await close();
    assert.equal(digest(binary),binarySha256);
    const report={
      result:'pass',completedUTC:new Date().toISOString(),node:process.version,binarySha256,legacySha256,
      heights,tipBefore,tipAfter,conflictInputTxid:conflict.coins[0].txid,inputTxid:current.coins[0].txid,
      conflictTxid:conflict.txid,txid:current.txid,reserve,inputSats:sats(current.coins[0].amount),feeRate:current.fee_rate,
      conflictPaymentSats:sats(conflict.amount),conflictFeeSats:sats(conflict.fee),conflictChangeSats:sats(conflict.change),
      conflictVsize:conflict.vsize,paymentSats:sats(current.amount),feeSats:sats(current.fee),changeSats:sats(current.change),
      vsize:current.vsize,witnessBytes,lockedReview:true,cancelledWithoutChange:true,
      missingConfirmationRefused:true,wrongIdRefused:true,recipientRefused:true,
      amountRefused:true,rateRefused:true,sameHeightReorgRefused:true,sameTipConflictRefused:true,
      directStaleRefused:true,replayRefused:true,legacySendRefused:true,oldDaemonRefused:true,
      signedMatchesReview:true,minedBoth:true,relocked:true,disconnected:true,level4:true,cleanShutdown:true
    };
    verifyPayment(report,binarySha256);
    return report;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(root,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,4);
    const report=await trial(resolve(process.argv[2]),resolve(process.argv[3]));
    console.log(JSON.stringify(report,null,2));
  } catch(error) {
    const line=error.stack?.match(/check-payment-review\.mjs:(\d+):/)?.[1]??'unknown';
    const code=Number.isInteger(error.code)?' RPC '+error.code:'';
    console.error('Payment trial failed during '+phase+' at line '+line+code);
    process.exitCode=1;
  }
}
