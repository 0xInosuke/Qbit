// Check for changes that a reservation directory alone cannot distinguish.
// Only the disposable test controller issues keys and sends test payments.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {start} from '../core/test-core.mjs';
import {verifySet} from '../wallet/backup-set.mjs';
import {listReservations} from '../wallet/reservations.mjs';
import {quiet} from '../wallet/server.mjs';

const path=file=>fileURLToPath(new URL('../'+file,import.meta.url));
const offline=JSON.parse(readFileSync(path('evidence/v0.8/stability.json'))).daemon_sha256;
const hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const sats=value=>Math.round(value*100_000_000);
let phase='setup';

export function verifyFreshness(report) {
  const {completedUTC,node,inputTxid,txid}=report;
  assert.equal(new Date(completedUTC).toISOString(),completedUTC);
  assert.match(node,/^v24\.\d+\.\d+$/);
  for (const id of [inputTxid,txid]) assert.match(id,/^[0-9a-f]{64}$/);
  assert.notEqual(inputTxid,txid);
  assert.deepEqual(report,{
    result:'pass',completedUTC,node,binarySha256:offline,inputTxid,txid,
    heights:[101,102,103],incomingSats:700000000,paymentSats:250000000,feeSats:2910,changeSats:449997090,
    requests:1,reservations:1,ordinaryAddresses:16,reserve:[15,14,14,14,13],descriptors:[16,16,32,32,32],
    wrongWalletRefused:true,bookUnchanged:true,bookOnlyStillPassed:true,
    staleChangeRefused:true,staleBatchRefused:true,refusalsLeftEmpty:true,
    freshAccepted:true,nextAddressMatched:true,restoredChange:true,sourceUnchanged:true,
    locked:true,disconnected:true,level4:true,cleanShutdown:true
  });
}

async function trial(binary) {
  quiet();
  assert.equal(hash(binary),offline);
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(s=>/--use[-_]env[-_]proxy/.test(s)));
  const root=mkdtempSync(join(tmpdir(),'qbit-freshness-'));
  const data=join(root,'node'),out=join(root,'out'),scratch=join(root,'scratch');
  let node;
  try {
    for (const dir of [data,out,scratch]) mkdirSync(dir,{mode:0o700});
    const secrets={payer:randomBytes(32).toString('hex'),receiver:randomBytes(32).toString('hex'),
      recipient:randomBytes(32).toString('hex')};
    function run(script,args,password,refuse=false) {
      const child=spawnSync(process.execPath,[path(script),...args],{encoding:'utf8',
        env:{...process.env,TMPDIR:scratch},timeout:90000,input:password?password+'\n':''});
      assert.equal(child.status,refuse?1:0);
      for (const value of [...Object.values(secrets),'__cookie__'])
        assert.ok(!(child.stderr+child.stdout).includes(value));
      assert.deepEqual(readdirSync(scratch),[]);
      if (!refuse) return JSON.parse(child.stdout);
      assert.equal(child.stdout,'');
      assert.deepEqual(readdirSync(out),[]);
      return child.stderr;
    }

    node=await start(binary,data);
    const {rpc,port}=node;
    const call=(cmd,name,...args)=>run('core/wallet-cli.mjs',
      ['--datadir',data,'--rpcport',String(port),cmd,name,...args],
      ['create','new','request','send'].includes(cmd)?secrets[name]:undefined);
    for (const name of ['payer','receiver','recipient']) call('create',name);
    const source=call('new','payer').address;
    const destination=call('new','recipient').address;
    await rpc('unloadwallet','recipient');
    const request=call('request','receiver','7',join(root,'request.dat'));
    const book=listReservations(data);
    assert.deepEqual(book,[request]);
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const heights=[];
    const mine=async blocks=>{
      const mined=await rpc('generatetoaddress',blocks,miner);
      await rpc('syncwithvalidationinterfacequeue');
      heights.push(await rpc('getblockcount'));
      return mined.at(-1);
    };
    phase='funding';
    await rpc('generatetoaddress',1,source);
    await mine(100);
    const {txid:inputTxid}=call('send','payer',request.address,'7','2','--confirm');
    const paid=await rpc('getrawtransaction',inputTxid,true,await mine(1));
    const credit=paid.vout.find(o=>o.scriptPubKey.address===request.address);
    const incomingSats=sats(credit.value);
    const reserve=[],descriptors=[];
    async function observe(name,amount) {
      const wallet=rpc.wallet(name);
      const funds=await wallet('getqbitbalance');
      assert.ok(funds.wallet_locked && sats(funds.spendable)===amount);
      assert.deepEqual(listReservations(data),book);
      assert.deepEqual(call('requests',name).requests,book);
      const rows=(await wallet('listdescriptors',false)).descriptors.map(d=>d.desc).sort();
      assert.equal(new Set(rows).size,rows.length);
      reserve.push(funds.reserve);
      descriptors.push(rows.length);
      return rows;
    }
    const sets=[];
    function capture(label) {
      const dir=join(root,label+'.qbitset');
      const {fingerprint,requests,reservations}=call('backup-set','receiver',dir);
      assert.deepEqual([requests,reservations],[1,1]);
      const pin=verifySet(dir,fingerprint);
      assert.deepEqual(pin.requests,book);
      assert.deepEqual(pin.reservations,book);
      const set={dir,fingerprint,pin};
      sets.push(set);
      return set;
    }
    function check({dir,fingerprint},wallet='receiver',stage=false,refuse=false) {
      const args=['--binary',binary,'--set',dir,'--fingerprint',fingerprint,'--current',data];
      if (wallet) args.push('--wallet',wallet,'--rpcport',String(port));
      if (stage) args.push('--into',out);
      const result=run(stage?'wallet/stage-restore.mjs':'wallet/rehearse.mjs',args,undefined,refuse);
      if (refuse) {
        if (wallet==='receiver') assert.match(result,/^Wallet key pool mismatch\./m);
        return;
      }
      assert.equal(result.result,stage?'staged':'pass');
      assert.deepEqual([result.requests,result.reservations,result.currentCompared],[1,1,true]);
      if (wallet) assert.equal(result.walletCompared,true);
      if (stage) assert.equal(result.rehearsed,true);
      else assert.ok(result.locked && result.disconnected && result.temporaryRemoved);
    }
    function stale(set) {
      // A positive control shows that the exact same files still pass the
      // legacy book-only rehearsal. Both live comparisons must now fail.
      check(set,null);
      check(set,'receiver',false,true);
      check(set,'receiver',true,true);
    }
    phase='compare initial backup';
    const first=await observe('receiver',incomingSats);
    const original=capture('original');
    check(original);
    phase='spend with change';
    const spend=call('send','receiver',destination,'2.5','2','--confirm');
    const txid=spend.txid;
    assert.deepEqual(await rpc('getrawmempool'),[txid]);
    const tx=await rpc('getrawtransaction',txid,true,await mine(1));
    assert.equal(tx.vin.length,1);
    assert.deepEqual([tx.vin[0].txid,tx.vin[0].vout],[inputTxid,credit.n]);
    assert.equal(tx.vout.length,2);
    const paymentSats=sats(tx.vout.find(o=>o.scriptPubKey.address===destination).value);
    const change=tx.vout.find(o=>o.scriptPubKey.address!==destination);
    const changeSats=sats(change.value),feeSats=sats(spend.fee);
    assert.equal(changeSats,sats(spend.change));
    assert.equal(incomingSats,paymentSats+changeSats+feeSats);
    const changeAddress=change.scriptPubKey.address;
    const changed=await rpc.wallet('receiver')('getaddressinfo',changeAddress);
    assert.ok(changed.ismine && changed.ischange && changeAddress!==request.address);
    phase='detect change with identical descriptors';
    assert.deepEqual(await observe('receiver',changeSats),first);
    stale(original);
    const updated=capture('after-change');
    check(updated);
    // Another locked wallet shares the book, descriptor count and reserve.
    // Its public programs are distinct.
    const payer=rpc.wallet('payer');
    assert.equal((await payer('getqbitbalance')).reserve,reserve[1]);
    const other=(await payer('listdescriptors',false)).descriptors.map(d=>d.desc).sort();
    assert.equal(other.length,first.length);
    assert.notDeepEqual(other,first);
    check(updated,'payer',false,true);
    phase='refill with equal reserve';
    const ordinary=new Set();
    for (let i=0;i<16;i++) ordinary.add(call('new','receiver').address);
    assert.ok(!ordinary.has(request.address) && !ordinary.has(changeAddress));
    const second=await observe('receiver',changeSats);
    assert.ok(first.every(row=>second.includes(row)));
    assert.equal(reserve[1],reserve[2]);
    assert.equal(second.length,first.length+16);
    phase='detect a different batch';
    stale(updated);
    const current=capture('refilled');
    check(current);
    check(current,'receiver',true);
    assert.deepEqual(listReservations(out),book);
    assert.equal(hash(join(current.dir,'wallet.dat')),hash(join(out,'wallet.dat')));
    // Measure the next slot once on the disposable original. Retire that
    // wallet before opening the staged copy under a new wallet name.
    phase='compare the next unused address';
    const next=call('new','receiver').address;
    assert.ok(!ordinary.has(next) && next!==request.address && next!==changeAddress);
    await rpc('unloadwallet','receiver');
    assert.deepEqual(await rpc('listwallets'),['payer']);
    renameSync(join(data,'qbit-requests'),join(root,'original-book'));
    renameSync(join(out,'qbit-requests'),join(data,'qbit-requests'));
    call('restore','recovered',join(out,'wallet.dat'));
    secrets.recovered=secrets.receiver;
    assert.deepEqual(await observe('recovered',changeSats),second);
    const coins=await rpc.wallet('recovered')('listunspent');
    assert.ok(coins.some(c=>c.txid===txid && c.vout===change.n && sats(c.amount)===changeSats));
    assert.equal(call('new','recovered').address,next);
    assert.deepEqual(await observe('recovered',changeSats),second);
    for (const {dir,fingerprint,pin} of sets) assert.deepEqual(verifySet(dir,fingerprint),pin);
    phase='shutdown';
    const network=await rpc('getnetworkinfo');
    assert.ok(network.networkactive===false && network.connections===0);
    assert.equal(await rpc('verifychain',4,0),true);
    assert.equal(await node.shutdown(),0);
    node=undefined;
    const report={result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      binarySha256:offline,inputTxid,txid,heights,incomingSats,paymentSats,feeSats,changeSats,
      requests:book.length,reservations:book.length,ordinaryAddresses:ordinary.size,reserve,descriptors,
      wrongWalletRefused:true,bookUnchanged:true,bookOnlyStillPassed:true,
      staleChangeRefused:true,staleBatchRefused:true,refusalsLeftEmpty:true,
      freshAccepted:true,nextAddressMatched:true,restoredChange:true,sourceUnchanged:true,
      locked:true,disconnected:true,level4:true,cleanShutdown:true};
    verifyFreshness(report);
    return report;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(root,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])),null,2));
  } catch (error) {
    const line=error.stack?.match(/check-freshness\.mjs:(\d+):/)?.[1]??'unknown';
    console.error('Freshness trial failed during '+phase+' at line '+line);
    process.exitCode=1;
  }
}
