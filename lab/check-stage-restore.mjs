// Exercise the terminal tools against actual encrypted disposable wallets.
// Rehearsal never unlocks. Only the independent controller requests a spend.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {watch,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {start} from '../core/test-core.mjs';
import {verifySet} from '../wallet/backup-set.mjs';
import {quiet} from '../wallet/server.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const sats=amount=>Math.round(amount*1e8);
const cli=fileURLToPath(new URL('../core/wallet-cli.mjs',import.meta.url));
const stageScript=fileURLToPath(new URL('../wallet/stage-restore.mjs',import.meta.url));
const offline=JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256;
let phase='setup';

export function verifyStage(report) {
  const {node,completedUTC,inputTxid,spendTxid}=report;
  assert.match(node,/^v24\.\d+\.\d+$/);
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  for (const id of [inputTxid,spendTxid]) assert.match(id,/^[a-f0-9]{64}$/);
  assert.notEqual(inputTxid,spendTxid);
  assert.deepEqual(report,{result:'pass',completedUTC,node,binarySha256:offline,
    requests:2,reservations:2,heights:[101,102,103],inputTxid,spendTxid,
    incomingSats:700000000,returnedSats:250000000,changeSats:449997090,feeSats:2910,
    witnessBytes:[3309,1952],wrongPinLeftEmpty:true,p2pBinaryRefused:true,existingRefused:true,cancelledBeforeCopy:true,
    rehearsalCleaned:true,originalNodeUnchanged:true,sourceUnchanged:true,
    restoredFromCopy:true,sameInputSpent:true,secondUnpaid:true,locked:true,
    disconnected:true,level4:true,cleanShutdown:true});
}

async function trial(binary,p2pBinary) {
  quiet();
  assert.equal(hash(readFileSync(binary)),offline);
  assert.equal(hash(readFileSync(p2pBinary)),JSON.parse(readFileSync(new URL('../evidence/v0.9/guard.json',import.meta.url))).daemonSHA256);
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(flag=>/--use[-_]env[-_]proxy/.test(flag)));
  const root=mkdtempSync(join(tmpdir(),'qbit-stage-trial-'));
  const data=join(root,'node'),out=join(root,'out'),scratch=join(root,'scratch');
  const set=join(root,'receiver.qbitset');
  let node;
  try {
    for (const dir of [data,out,scratch]) mkdirSync(dir,{mode:0o700});
    const secrets={payer:randomBytes(32).toString('hex'),receiver:randomBytes(32).toString('hex')};
    function run(file,args,password,refuse=false) {
      const child=spawnSync(process.execPath,[file,...args],{env:{...process.env,TMPDIR:scratch},
        timeout:90000,encoding:'utf8',input:password?password+'\n':''});
      assert.equal(child.status,refuse?1:0);
      for (const secret of [...Object.values(secrets),'__cookie__']) {
        assert.ok(!(child.stderr+child.stdout).includes(secret));
      }
      assert.deepEqual(readdirSync(scratch),[]);
      if (refuse) {
        assert.equal(child.stdout,'');
        return;
      }
      return JSON.parse(child.stdout);
    }
    node=await start(binary,data);
    const {rpc,port}=node;
    const call=(command,name,...args)=>run(cli,['--datadir',data,'--rpcport',String(port),command,name,...args],
      ['request','send','new','create'].includes(command)?secrets[name]:undefined);
    for (const name of ['payer','receiver']) call('create',name);
    const source=call('new','payer').address;
    const destination=call('new','payer').address;
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const one=call('request','receiver','7',join(root,'first.dat'));
    const two=call('request','receiver','7',join(root,'second.dat'));
    assert.notEqual(one.address,two.address);
    assert.notEqual(one.id,two.id);
    const issued=call('requests','receiver').requests;
    const sync=()=>rpc('syncwithvalidationinterfacequeue');
    await rpc('generatetoaddress',1,source);
    await rpc('generatetoaddress',100,miner);
    await sync();
    const heights=[await rpc('getblockcount')];
    phase='confirmed incoming payment';
    const {txid:inputTxid}=call('send','payer',one.address,'7','2','--confirm');
    const [block]=await rpc('generatetoaddress',1,miner);
    await sync();
    heights.push(await rpc('getblockcount'));
    const paid=await rpc('getrawtransaction',inputTxid,true,block);
    const credit=paid.vout.find(o=>o.scriptPubKey.address===one.address);
    const incomingSats=sats(credit.value);
    const inventory=async()=>[await rpc('getbestblockhash'),await rpc('getrawmempool',false,true),
      await rpc('listwallets'),call('balance','receiver'),call('requests','receiver')];
    phase='complete backup';
    const {fingerprint,requests,reservations}=call('backup-set','receiver',set);
    const expected=verifySet(set,fingerprint);
    assert.deepEqual(expected.requests,issued);
    const before=await inventory();
    const stage=(bin,pin,fail)=>run(stageScript,['--binary',bin,'--set',set,'--current',data,
      '--fingerprint',pin,'--into',out],undefined,fail);
    phase='declined staging';
    const wrong=(fingerprint[0]==='0'?'1':'0')+fingerprint.slice(1);
    stage(binary,wrong,true);
    assert.deepEqual(readdirSync(out),[]);
    stage(p2pBinary,fingerprint,true);
    assert.deepEqual(readdirSync(out),[]);
    phase='interrupted staging';
    // Interrupt exactly when the private rehearsal folder appears. This
    // barrier avoids guessing how long the disposable daemon takes to boot.
    let stopped=false;
    const watcher=watch(scratch,(event,name)=>{
      if (event==='rename' && name?.startsWith('qbit-rehearse-') && !stopped)
        stopped=child.kill('SIGINT');
    });
    const child=spawn(process.execPath,[stageScript,'--binary',binary,'--set',set,'--current',data,
      '--fingerprint',fingerprint,'--into',out],{env:{...process.env,TMPDIR:scratch},stdio:['ignore','pipe','ignore']});
    let stdout=0;
    child.stdout.on('data',chunk=>{stdout+=chunk.length;});
    const timeout=setTimeout(()=>child.kill('SIGKILL'),90000);
    try { assert.deepEqual(await once(child,'close'),[1,null]); }
    finally { clearTimeout(timeout); watcher.close(); }
    assert.ok(stopped && stdout===0);
    assert.deepEqual(readdirSync(scratch),[]);
    assert.deepEqual(readdirSync(out),[]);
    phase='disconnected rehearsal and staging';
    assert.deepEqual(stage(binary,fingerprint,false),{result:'staged',requests:2,reservations:2,
      currentCompared:true,rehearsed:true});
    stage(binary,fingerprint,true);
    assert.deepEqual(readdirSync(out).sort(),['qbit-requests','wallet.dat']);
    assert.deepEqual(before,await inventory());
    assert.deepEqual(expected,verifySet(set,fingerprint));
    for (const name of ['wallet.dat',...issued.map(r=>join('qbit-requests',r.address+'.json'))]) {
      const a=join(set,name),b=join(out,name);
      assert.equal(hash(readFileSync(a)),hash(readFileSync(b)));
      assert.notEqual(lstatSync(a).ino,lstatSync(b).ino);
    }
    phase='restore on the original private ledger';
    await rpc('unloadwallet','receiver');
    renameSync(join(data,'qbit-requests'),join(root,'original-book'));
    renameSync(join(out,'qbit-requests'),join(data,'qbit-requests'));
    call('restore','recovered',join(out,'wallet.dat'));
    secrets.recovered=secrets.receiver;
    assert.deepEqual(call('requests','recovered').requests,issued);
    const restored=rpc.wallet('recovered');
    const ready=call('balance','recovered');
    assert.ok(ready.wallet_locked && sats(ready.spendable)===incomingSats);
    phase='independent spend after recovery';
    const spend=call('send','recovered',destination,'2.5','2','--confirm');
    const spendTxid=spend.txid;
    assert.deepEqual(await rpc('getrawmempool'),[spendTxid]);
    const [confirmed]=await rpc('generatetoaddress',1,miner);
    await sync();
    heights.push(await rpc('getblockcount'));
    const tx=await rpc('getrawtransaction',spendTxid,true,confirmed);
    assert.equal(tx.vin.length,1);
    const [input]=tx.vin;
    assert.deepEqual([input.txid,input.vout],[inputTxid,credit.n]);
    const witnessBytes=input.txinwitness.map(item=>item.length/2);
    const returnedSats=sats(tx.vout.find(o=>o.scriptPubKey.address===destination).value);
    const changeSats=sats(spend.change),feeSats=sats(spend.fee);
    assert.equal(incomingSats,returnedSats+changeSats+feeSats);
    const funds=call('balance','recovered');
    assert.ok(funds.wallet_locked && sats(funds.spendable)===changeSats);
    const [untouched]=await restored('listreceivedbyaddress',0,true,true,two.address);
    assert.equal(untouched.amount,0);
    assert.deepEqual(untouched.txids,[]);
    assert.deepEqual(call('requests','recovered').requests,issued);
    assert.deepEqual(verifySet(set,fingerprint),expected);
    const network=await rpc('getnetworkinfo');
    assert.ok(network.networkactive===false && network.connections===0);
    assert.equal(await rpc('verifychain',4,0),true);
    assert.equal(await node.shutdown(),0);
    node=undefined;
    const report={result:'pass',completedUTC:new Date().toISOString(),node:process.version,binarySha256:offline,
      requests,reservations,heights,inputTxid,spendTxid,incomingSats,returnedSats,changeSats,feeSats,
      witnessBytes,wrongPinLeftEmpty:true,p2pBinaryRefused:true,existingRefused:true,cancelledBeforeCopy:true,
      rehearsalCleaned:true,originalNodeUnchanged:true,sourceUnchanged:true,restoredFromCopy:true,
      sameInputSpent:true,secondUnpaid:true,locked:true,disconnected:true,level4:true,cleanShutdown:true};
    verifyStage(report);
    return report;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(root,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,4);
    console.log(JSON.stringify(await trial(resolve(process.argv[2]),resolve(process.argv[3])),null,2));
  } catch (error) {
    const line=error.stack?.match(/check-stage-restore\.mjs:(\d+):/)?.[1]??'unknown';
    console.error('Staging failed during '+phase+' at line '+line);
    process.exitCode=1;
  }
}
