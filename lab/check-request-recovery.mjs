// Exercise the actual CLI and a private viewer on a disconnected regtest daemon.
// Restore the encrypted wallet with its reservation directory and verify both independently.
import {interruptForRecovery} from './start-recovery.mjs';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {quiet} from '../wallet/server.mjs';

const cli=fileURLToPath(new URL('../core/wallet-cli.mjs',import.meta.url));
const server=fileURLToPath(new URL('../wallet/server.mjs',import.meta.url));
const amount=250_000_000;
const digest=data=>createHash('sha256').update(data).digest('hex');
const fileHash=file=>digest(readFileSync(file));
const fingerprint=({address,id,expectedSats})=>digest(JSON.stringify([id,address,expectedSats]));
const hex=/^[0-9a-f]{64}$/;
const flags=['twoDistinctAddresses','twoDistinctIds','abruptRestart','unpaidCollisionRefused',
  'noCollisionBackup','staleLegacyRefused','oldCursorUnchanged','nativeCollisionProved',
  'renamedRestore','foreignRefused','wrongAmountRefused',
  'staleAddressCleared','labelRecovered','encryptedBackupsUnchanged','receiverLocked',
  'reservedLabelRefused','missingBookListRefused','missingBookViewRefused',
  'copiedBookRecovered','freshHistoryEmpty','disconnected','level4','cleanShutdown'];
let stage='startup';

// An exact allowlist keeps unexpected fields out of the published report.
export function verifyRecovery(report) {
  const {completedUTC,node,binarySha256,issued}=report;
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  assert.match(node,/^v24\.\d+\.\d+$/);
  assert.match(binarySha256,hex);
  assert.ok(Array.isArray(issued) && issued.length===2 && issued[0]!==issued[1]);
  for (const binding of issued) assert.match(binding,hex);
  assert.deepEqual(report,{
    result:'pass',completedUTC,node,binarySha256,expectedSats:amount,
    issued,restarted:issued,restored:issued,afterPayment:issued,freshRestore:issued,
    observations:[
      {height:101,status:'waiting',confirmed:0,pending:0,outputs:0},
      {height:101,status:'pending',confirmed:0,pending:amount,outputs:1},
      {height:102,status:'confirmed',confirmed:amount,pending:0,outputs:1},
      {height:102,status:'confirmed',confirmed:amount,pending:0,outputs:1},
      {height:102,status:'waiting',confirmed:0,pending:0,outputs:0},
      {height:1,status:'waiting',confirmed:0,pending:0,outputs:0}
    ],
    ...Object.fromEntries(flags.map(name=>[name,true]))
  });
}

async function viewer(args,inspect) {
  const child=spawn(process.execPath,[server,...args],{stdio:['ignore','pipe','ignore']});
  const done=once(child,'exit');
  const timeout=setTimeout(()=>child.kill('SIGKILL'),60000);
  try {
    let link;
    for await (const line of createInterface({input:child.stdout})) {
      if (line.startsWith('http://')) { link=new URL(line); break; }
    }
    if (!inspect) {
      assert.ok(!link);
      return;
    }
    assert.ok(link && link.origin==='http://127.0.0.1:'+link.port && link.pathname==='/' &&
      !link.search && /^#session=[a-f0-9]{64}$/.test(link.hash));
    const token=link.hash.slice('#session='.length);
    await inspect(async()=>{
      const res=await fetch(link.origin+'/api',{headers:{Authorization:'Bearer '+token},
        redirect:'error',signal:AbortSignal.timeout(15000)});
      assert.equal(res.status,200);
      const text=await res.text();
      assert.ok(!text.includes(token) && !/passphrase|cookie|privatekey|walletname|scriptPubKey/i.test(text));
      return JSON.parse(text);
    });
  } finally {
    if (child.exitCode===null) child.kill('SIGINT');
    const status=await done;
    clearTimeout(timeout);
    assert.deepEqual(status,[inspect?0:1,null]);
  }
}

async function check(binary) {
  quiet();
  if (process.env.NODE_USE_ENV_PROXY==='1' || [process.env.NODE_OPTIONS,...process.execArgv]
      .some(arg=>/--use[-_]env[-_]proxy/.test(arg))) throw new Error('Disable environment proxies');
  const {start}=await import('../core/test-core.mjs');
  const binarySha256=fileHash(binary);
  const dir=mkdtempSync(join(tmpdir(),'qbit-request-recovery-'));
  const original=join(dir,'node'),first=join(dir,'first.dat'),latest=join(dir,'latest.dat');
  let data=original;
  const refused=join(dir,'refused.dat');
  let node;
  try {
    mkdirSync(data,{mode:0o700});
    const secret=randomBytes(32).toString('hex');
    const options=()=>['--datadir',data,'--rpcport',String(node.port)];
    function call(args,fail=false) {
      const issue=['request','new'].includes(args[0]);
      const result=spawnSync(process.execPath,[cli,...options(),...args],{
        input:issue?secret+'\n':'',encoding:'utf8',timeout:45000,killSignal:'SIGKILL'});
      assert.equal(result.status,fail?1:0);
      assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret));
      if (fail) {
        assert.ok(!result.stdout.trim() && !/qbcrt1z/.test(result.stderr));
        return;
      }
      return JSON.parse(result.stdout);
    }
    const locked=async name=>{
      const info=await node.rpc.wallet(name)('getwalletinfo');
      assert.deepEqual([info.walletname,info.private_keys_enabled,info.unlocked_until],[name,true,0]);
    };
    const issue=async(path,coins)=>{
      const item=call(['request','receiver',coins,path]);
      assert.match(item.address,/^qbcrt1z[ac-hj-np-z02-9]{58}$/);
      assert.match(item.id,/^[a-f0-9]{32}$/);
      assert.deepEqual(item,{address:item.address,id:item.id,expectedSats:amount});
      const stat=lstatSync(path);
      assert.ok(stat.isFile() && stat.nlink===1 && stat.size>0 && !(stat.mode & 0o077));
      await locked('receiver');
      return item;
    };
    node=await start(binary,data);
    await node.rpc('createwallet','receiver',false,true,secret);
    stage='two unpaid requests';
    const a=await issue(first,'2.5');
    const beforeFirst=fileHash(first);
    const b=await issue(latest,'2.50000000');
    const beforeLatest=fileHash(latest);
    assert.notEqual(a.address,b.address);
    assert.notEqual(a.id,b.id);
    assert.notEqual(beforeFirst,beforeLatest);
    const issued=[a,b].map(fingerprint).sort();
    const records=name=>{
      const {requests}=call(['requests',name]);
      const snapshot=requests.map(fingerprint).sort();
      assert.deepEqual(snapshot,issued);
      for (const row of requests) assert.deepEqual(row,row.address===a.address?a:b);
      return snapshot;
    };
    records('receiver');
    stage='legacy label rejected without key consumption';
    const inventory=()=>node.rpc.wallet('receiver')('getqbitbalance');
    const reserved=await inventory();
    assert.ok(reserved.reserve>0 && reserved.wallet_locked);
    call(['new','receiver','qbit-request:v1:invalid'],true);
    assert.deepEqual(await inventory(),reserved);
    stage='abrupt daemon restart';
    await interruptForRecovery(node, data);
    node=undefined;
    node=await start(binary,data);
    const {rpc}=node;
    if (!(await rpc('listwallets')).includes('receiver')) await rpc('loadwallet','receiver');
    await locked('receiver');
    const restarted=records('receiver');
    await rpc('unloadwallet','receiver');

    // Neither address has appeared on chain. An old key cursor can return the
    // second destination, so an on-chain duplicate check alone is insufficient.
    stage='stale restore before first payment';
    assert.equal(await rpc('getblockcount'),0);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    await rpc('restorewallet','older',first);
    const older=rpc.wallet('older');
    const unused=await older('getaddressinfo',b.address);
    assert.equal(unused.ismine,true);
    assert.deepEqual(unused.labels,[]);
    const oldInventory=await older('getqbitbalance');
    for (const args of [['request','older','3',refused],['new','older','Another']]) {
      call(args,true);
      assert.deepEqual(await older('getqbitbalance'),oldInventory);
      assert.deepEqual((await older('getaddressinfo',b.address)).labels,[]);
      await locked('older');
    }
    assert.ok(!existsSync(refused));
    // Control using only the disposable older wallet. Core's unguarded cursor
    // would have selected the same unpaid destination. Never publish it.
    stage='native stale cursor control';
    await older('walletpassphrase',secret,30);
    try { assert.equal(await older('getnewqbitaddress','Stale'),b.address); }
    finally { await older('walletlock'); }
    assert.equal((await older('getqbitbalance')).reserve,oldInventory.reserve-1);
    await locked('older');
    await viewer([...options(),'--wallet','older','--request',b.address]);
    await rpc('unloadwallet','older');

    stage='latest restore under a new name';
    await rpc('restorewallet','recovered',latest);
    const receiver=rpc.wallet('recovered');
    await locked('recovered');
    const restored=records('recovered');
    const pass=randomBytes(32).toString('hex');
    await rpc('createwallet','payer',false,true,pass);
    const payer=rpc.wallet('payer');
    async function send(method,...params) {
      await payer('walletpassphrase',pass,30);
      try { return await payer(method,...params); }
      finally { await payer('walletlock'); }
    }
    const source=await send('getnewqbitaddress');
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const sync=()=>rpc('syncwithvalidationinterfacequeue');
    const [firstBlock]=await rpc('generatetoaddress',1,source);
    await rpc('generatetoaddress',100,miner);
    await sync();
    stage='foreign wallet and amount override';
    await viewer([...options(),'--wallet','payer','--request',b.address]);
    const args=[...options(),'--wallet','recovered'];
    await viewer([...args,'--receive',b.address,'--amount','2.50000001']);
    const observations=[];
    let txid;
    async function observe(get,target,status) {
      const s=await get(),r=s.receive;
      assert.deepEqual([s.walletLocked,s.stale,s.peers],[true,false,0]);
      assert.equal(r.saved,true);
      assert.deepEqual([r.address,r.expectedSats,r.status],[target.address,amount,status]);
      assert.ok(!JSON.stringify(s).includes(target.id));
      if (status!=='waiting') assert.equal(r.payments[0].txid,txid);
      observations.push({height:s.height,status,confirmed:r.confirmedSats,pending:r.pendingSats,outputs:r.payments.length});
      return s;
    }
    stage='recovered viewer';
    await viewer([...args,'--request',b.address],async get=>{
      await observe(get,b,'waiting');
      stage='payment to the second request';
      ({txid}=await send('sendqbit',b.address,amount/1e8,2));
      await sync();
      await observe(get,b,'pending');
      await rpc('generatetoaddress',1,miner);
      await sync();
      await observe(get,b,'confirmed');
      stage='changed receiving label';
      const {labels}=await receiver('getaddressinfo',b.address);
      assert.equal(labels.length,1);
      await receiver('setlabel',b.address,'Changed');
      const stale=await get();
      assert.ok(stale.stale && stale.walletLocked===null && !('receive' in stale) &&
        !JSON.stringify(stale).includes(b.address));
      await receiver('setlabel',b.address,labels[0]);
      await observe(get,b,'confirmed');
    });
    stage='unpaid first request';
    await viewer([...args,'--request',a.address],get=>observe(get,a,'waiting'));
    const afterPayment=records('recovered');
    assert.equal(fileHash(first),beforeFirst);
    assert.equal(fileHash(latest),beforeLatest);
    await locked('recovered');
    const net=await rpc('getnetworkinfo');
    assert.deepEqual([net.networkactive,net.connections],[false,0]);
    assert.equal(await rpc('verifychain',4,0),true);
    stage='shutdown';
    assert.equal(await node.shutdown(),0);
    node=undefined;

    // A backup from height zero can be restored onto a separate regtest chain.
    // Do not copy any chain, pool, labels or receipts from the running wallet.
    stage='empty recovery directory';
    data=join(dir,'fresh');
    mkdirSync(data,{mode:0o700});
    node=await start(binary,data);
    const fresh=node.rpc;
    const {address:other}=await fresh('decodescript','0014'+randomBytes(20).toString('hex'));
    const [newTip]=await fresh('generatetoaddress',1,other);
    assert.notEqual(newTip,firstBlock);
    await fresh('restorewallet','transferred',latest);
    await fresh('syncwithvalidationinterfacequeue');
    await locked('transferred');
    const transfer=[...options(),'--wallet','transferred','--request',b.address];
    const book=join(data,'qbit-requests');
    stage='missing reservation directory';
    assert.ok(!existsSync(book));
    call(['requests','transferred'],true);
    await viewer(transfer);
    assert.ok(!existsSync(book));
    stage='copying reservations from the stopped node';
    cpSync(join(original,'qbit-requests'),book,{recursive:true,force:false,errorOnExist:true});
    assert.equal(lstatSync(book).mode&0o777,0o700);
    const freshRestore=records('transferred');
    stage='independent chain without prior payment';
    await viewer(transfer,async get=>{
      const snapshot=await observe(get,b,'waiting');
      assert.deepEqual([snapshot.tip,snapshot.spendableSats,snapshot.pendingSats,snapshot.receipts],
        [newTip,0,0,[]]);
    });
    assert.deepEqual(await fresh('getrawmempool'),[]);
    await locked('transferred');
    assert.equal(fileHash(latest),beforeLatest);
    const freshNet=await fresh('getnetworkinfo');
    assert.deepEqual([freshNet.networkactive,freshNet.connections],[false,0]);
    assert.equal(await fresh('verifychain',4,0),true);
    stage='second shutdown';
    assert.equal(await node.shutdown(),0);
    node=undefined;
    const result={result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      binarySha256,expectedSats:amount,issued,restarted,restored,afterPayment,freshRestore,observations,
      ...Object.fromEntries(flags.map(name=>[name,true]))};
    stage='report validation';
    verifyRecovery(result);
    return result;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,3);
    console.log(JSON.stringify(await check(resolve(process.argv[2])),null,2));
  } catch {
    console.error('Request recovery check failed during '+stage);
    process.exitCode=1;
  }
}
