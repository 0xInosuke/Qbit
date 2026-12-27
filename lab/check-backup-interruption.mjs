// Interrupt the reservation client at a real IPC barrier. Only the disposable
// controller knows the wallet passphrase. No child can initiate a backup over IPC.
import assert from 'node:assert/strict';
import {fork,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {on,once} from 'node:events';
import {copyFileSync,cpSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,
  readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {newRequest} from '../wallet/requests.mjs';
import {verifySet} from '../wallet/backup-set.mjs';
import {quiet} from '../wallet/server.mjs';

const script=name=>fileURLToPath(new URL('../'+name,import.meta.url));
const cli=script('core/wallet-cli.mjs'),rehearsal=script('wallet/rehearse.mjs');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex=/^[a-f0-9]{64}$/;
const binding=({id,address,expectedSats})=>digest(JSON.stringify([id,address,expectedSats]));
const amount=250_000_000;
let stage='startup';

export function verifyInterruption(report) {
  const {completedUTC,node,binarySha256,bindingSha256}=report;
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  assert.match(node,/^v24\.\d+\.\d+$/);
  assert.equal(binarySha256,JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256);
  assert.match(bindingSha256,hex);
  assert.deepEqual(report,{
    result:'pass',completedUTC,node,binarySha256,bindingSha256,
    expectedSats:amount,clientSignal:'SIGKILL',lockedAtBarrier:true,backupCallsBeforeKill:0,
    sameBindingRecovered:true,reserveAfterKill:15,reserveAfterBackup:15,
    incompletePreserved:true,completePreserved:true,
    first:{requests:1,reservations:1},latest:{requests:2,reservations:3},
    currentInitially:true,priorStillValid:true,priorRejectedAsCurrent:true,latestCurrent:true,
    wrongFingerprintRejected:true,damagedWalletRejected:true,swappedWalletRejected:true,
    wrongBookRejected:true,wrongAssignmentRejected:true,sourceUnchanged:true,temporaryRemoved:true,restoredAndUnlocked:true,
    relocked:true,disconnected:true,cleanShutdown:true
  });
}

// The child runs the production reservation code. The parent serves a bounded
// wallet RPC subset so credentials never cross the IPC channel.
async function issue(root) {
  async function wallet(method,...params) {
    const response=once(process,'message');
    process.send({method,params});
    const [reply]=await response;
    return reply.result;
  }
  let record;
  try { record=await newRequest(wallet,root,amount); }
  finally { await wallet('walletlock'); }
  assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
  process.send({ready:binding(record)});
  await once(process,'disconnect');
}

async function interrupt(wallet,root) {
  const allowed=new Set(['getwalletinfo','listreceivedbyaddress','getnewqbitaddress','getaddressinfo','walletlock']);
  const child=fork(fileURLToPath(import.meta.url),['--issue',root],{
    stdio:['ignore','ignore','ignore','ipc'],execArgv:[]});
  const done=once(child,'exit');
  let issued=0,relocked=0;
  try {
    for await (const [msg] of on(child,'message',{close:['exit'],signal:AbortSignal.timeout(45000)})) {
      if (msg.ready) {
        assert.match(msg.ready,hex);
        assert.deepEqual([issued,relocked],[1,1]);
        assert.equal((await wallet('getwalletinfo')).unlocked_until,0);
        assert.ok(child.kill('SIGKILL'));
        const [code,signal]=await done;
        assert.deepEqual([code,signal],[null,'SIGKILL']);
        return {bindingSha256:msg.ready,clientSignal:signal};
      }
      assert.ok(allowed.has(msg.method) && Array.isArray(msg.params));
      if (msg.method==='getnewqbitaddress') issued++;
      if (msg.method==='walletlock') relocked++;
      child.send({result:await wallet(msg.method,...msg.params)});
    }
    throw new Error('Client exited before the barrier');
  } finally {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await done;
  }
}

// Only apply this to the tiny private directories created by this trial.
function snapshot(path) {
  const s=lstatSync(path);
  if (s.isDirectory()) return readdirSync(path).sort().map(name=>[name,snapshot(join(path,name))]);
  assert.ok(s.isFile() && s.nlink===1 && !(s.mode&0o077));
  return digest(readFileSync(path));
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(arg=>/--use[-_]env[-_]proxy/.test(arg)));
  const {start}=await import('../core/test-core.mjs');
  const binarySha256=digest(readFileSync(binary));
  const root=mkdtempSync(join(tmpdir(),'qbit-backup-interrupt-'));
  const data=join(root,'node'),sets=join(root,'sets'),scratch=join(root,'rehearsal');
  let node;
  try {
    for (const dir of [data,sets,scratch]) mkdirSync(dir,{mode:0o700});
    const secret=randomBytes(32).toString('hex'),otherSecret=randomBytes(32).toString('hex');
    node=await start(binary,data);
    const {rpc,port}=node;
    const wallet=rpc.wallet('receiver');
    await rpc('createwallet','receiver',false,true,secret);
    const invoke=(file,args,fail=false,password)=>{
      const child=spawnSync(process.execPath,[file,...args],{
        env:{...process.env,TMPDIR:scratch},input:password?password+'\n':'',
        encoding:'utf8',timeout:90000,maxBuffer:1048576});
      assert.equal(child.status,fail?1:0);
      for (const output of [child.stdout,child.stderr])
        assert.ok(!output.includes(secret) && !output.includes(otherSecret) && !output.includes('__cookie__'));
      assert.ok(!child.stderr.includes('qbcrt1z'));
      if (fail) {
        assert.ok(!child.stdout.trim());
        return;
      }
      return JSON.parse(child.stdout);
    };
    const call=(args,fail,password)=>invoke(cli,['--datadir',data,'--rpcport',String(port),...args],fail,password);
    const list=name=>call(['requests',name]).requests;
    const make=(name,label,requests,reservations)=>{
      const path=join(sets,label);
      const result=call(['backup-set',name,path]);
      assert.match(result.fingerprint,hex);
      assert.deepEqual(result,{fingerprint:result.fingerprint,requests,reservations});
      assert.deepEqual(readdirSync(path).sort(),['manifest.json','qbit-requests','wallet.dat']);
      return {path,...result};
    };
    const rehearse=({path,fingerprint,requests,reservations},current,fail=false)=>{
      const before=snapshot(path);
      const result=invoke(rehearsal,['--binary',binary,'--set',path,'--fingerprint',fingerprint,
        ...(current?['--current',data]:[])],fail);
      assert.deepEqual(snapshot(path),before);
      assert.deepEqual(readdirSync(scratch),[]);
      if (!fail) assert.deepEqual(result,{result:'pass',requests,reservations,locked:true,
        disconnected:true,currentCompared:current,sourceUnchanged:true,temporaryRemoved:true});
    };

    stage='client interruption';
    await wallet('walletpassphrase',secret,60);
    const {clientSignal,bindingSha256}=await interrupt(wallet,data);
    const initial=await wallet('getqbitbalance');
    assert.ok(initial.wallet_locked && initial.reserve===15);
    assert.deepEqual(readdirSync(sets),[]);
    stage='reopen the reserved binding';
    const records=list('receiver');
    assert.equal(records.length,1);
    const [original]=records;
    assert.equal(original.expectedSats,amount);
    assert.equal(binding(original),bindingSha256);

    stage='incomplete destination';
    const unfinished=join(sets,'unfinished');
    mkdirSync(unfinished,{mode:0o700});
    writeFileSync(join(unfinished,'wallet.dat'),randomBytes(32),{mode:0o600,flag:'wx'});
    const partial=snapshot(unfinished);
    call(['backup-set','receiver',unfinished],true);
    assert.deepEqual(snapshot(unfinished),partial);

    stage='first complete backup';
    const first=make('receiver','first',1,1);
    const originalSet=snapshot(first.path);
    call(['backup-set','receiver',first.path],true);
    assert.deepEqual(snapshot(first.path),originalSet);
    assert.deepEqual(list('receiver'),records);
    const backedUp=await wallet('getqbitbalance');
    assert.deepEqual(backedUp,initial);
    stage='first rehearsal';
    rehearse(first,true);

    stage='new reservation and old set comparison';
    const next=call(['request','receiver','3',join(sets,'next.dat')],false,secret);
    assert.notEqual(next.address,original.address);
    assert.notEqual(next.id,original.id);
    rehearse(first,true,true);
    rehearse(first,false);
    assert.deepEqual(snapshot(first.path),originalSet);

    stage='multi-wallet reservation set';
    await rpc('createwallet','other',false,true,otherSecret);
    const foreign=call(['request','other','1',join(sets,'other.dat')],false,otherSecret);
    assert.ok(![original.address,next.address].includes(foreign.address));
    const latest=make('receiver','latest',2,3),foreignSet=make('other','foreign',1,3);
    const before=snapshot(latest.path);
    assert.notEqual(first.fingerprint,latest.fingerprint);
    assert.notEqual(foreignSet.fingerprint,latest.fingerprint);
    assert.deepEqual(snapshot(join(foreignSet.path,'qbit-requests')),snapshot(join(latest.path,'qbit-requests')));
    rehearse(latest,true);

    // Work on disposable copies only. Never modify either saved backup.
    stage='incorrect expected fingerprint';
    rehearse({...latest,fingerprint:first.fingerprint},false,true);
    const altered=(name,change)=>{
      const path=join(sets,name);
      cpSync(latest.path,path,{recursive:true,force:false,errorOnExist:true});
      change(path);
      rehearse({...latest,path},false,true);
    };
    stage='damaged wallet';
    altered('damaged',path=>{
      const file=join(path,'wallet.dat');
      const bytes=readFileSync(file);
      bytes[bytes.length-1]^=1;
      writeFileSync(file,bytes);
    });
    stage='different wallet with the same complete book';
    altered('swapped',path=>copyFileSync(join(foreignSet.path,'wallet.dat'),join(path,'wallet.dat')));
    // Semantic control. Both sets share the full book. A structurally valid
    // copy that assigns the receiver's two addresses to the other wallet
    // must fail when Core actually restores the encrypted wallet.
    stage='different address assignment with an internally consistent manifest';
    const swapped=join(sets,'swapped');
    const foreignManifest=JSON.parse(readFileSync(join(foreignSet.path,'manifest.json')));
    const assigned=JSON.parse(readFileSync(join(latest.path,'manifest.json'))).addresses;
    const manifest=Buffer.from(JSON.stringify({...foreignManifest,addresses:assigned})+'\n');
    writeFileSync(join(swapped,'manifest.json'),manifest);
    const mismatched={...latest,path:swapped,fingerprint:digest(manifest)};
    assert.equal(verifySet(swapped,mismatched.fingerprint).requests.length,2);
    rehearse(mismatched,true,true);
    stage='different reservation directory';
    altered('stale-book',path=>{
      const target=join(path,'qbit-requests');
      rmSync(target,{recursive:true});
      cpSync(join(first.path,'qbit-requests'),target,{recursive:true});
    });

    stage='reopen the unchanged encrypted backup';
    const after=list('receiver');
    assert.deepEqual(after.map(binding).sort(),[original,next].map(binding).sort());
    await rpc('unloadwallet','receiver');
    await rpc('restorewallet','reopened',join(latest.path,'wallet.dat'));
    const restored=rpc.wallet('reopened');
    assert.equal((await restored('getwalletinfo')).unlocked_until,0);
    assert.deepEqual(list('reopened'),after);
    assert.equal((await restored('getqbitbalance')).reserve,initial.reserve-1);
    await restored('walletpassphrase',secret,30);
    try { assert.ok((await restored('getwalletinfo')).unlocked_until>0); }
    finally { await restored('walletlock'); }
    assert.equal((await restored('getwalletinfo')).unlocked_until,0);
    assert.deepEqual(snapshot(latest.path),before);
    assert.deepEqual(snapshot(first.path),originalSet);
    assert.deepEqual(snapshot(unfinished),partial);
    assert.deepEqual(readdirSync(scratch),[]);
    const net=await rpc('getnetworkinfo');
    assert.deepEqual([net.networkactive,net.connections],[false,0]);
    stage='shutdown';
    assert.equal(await node.shutdown(),0);
    node=undefined;
    const counts=set=>({requests:set.requests,reservations:set.reservations});
    const result={result:'pass',completedUTC:new Date().toISOString(),node:process.version,binarySha256,
      bindingSha256,expectedSats:original.expectedSats,clientSignal,lockedAtBarrier:true,backupCallsBeforeKill:0,
      sameBindingRecovered:true,reserveAfterKill:initial.reserve,reserveAfterBackup:backedUp.reserve,
      incompletePreserved:true,completePreserved:true,first:counts(first),latest:counts(latest),
      currentInitially:true,priorStillValid:true,priorRejectedAsCurrent:true,latestCurrent:true,
      wrongFingerprintRejected:true,damagedWalletRejected:true,swappedWalletRejected:true,
      wrongBookRejected:true,wrongAssignmentRejected:true,sourceUnchanged:true,temporaryRemoved:true,restoredAndUnlocked:true,
      relocked:true,disconnected:true,cleanShutdown:true};
    stage='report validation';
    verifyInterruption(result);
    return result;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(root,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    if (process.send && process.argv[2]==='--issue') await issue(process.argv[3]);
    else {
      assert.equal(process.argv.length,3);
      console.log(JSON.stringify(await trial(resolve(process.argv[2])),null,2));
    }
  } catch {
    console.error('Interrupted backup check failed during '+stage);
    process.exitCode=1;
  }
}
