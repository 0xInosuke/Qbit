// Confirm that an old wallet cannot silently consume an unpaid receiving
// reservation as change through the terminal client. Offline regtest only.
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
const sha=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const sats=x=>Math.round(x*100_000_000);
let stage='setup';

export function verifyChange(r) {
  assert.match(r.binarySha256,/^[a-f0-9]{64}$/);
  assert.equal(r.binarySha256,JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256);
  assert.match(r.node,/^v24\./);
  assert.equal(new Date(r.completedUTC).toISOString(),r.completedUTC);
  assert.deepEqual(r,{result:'pass',binarySha256:r.binarySha256,node:r.node,completedUTC:r.completedUTC,
    heights:[101,102],unpaidBefore:true,oldPreviewBlocked:true,oldSendBlocked:true,oldCursorUnchanged:true,
    oldPoolEmpty:true,currentPreviewMatches:true,paymentSats:250000000,feeSats:2910,changeSats:4749997090,
    distinctChange:true,requestStillUnpaid:true,locked:true,disconnected:true,level4:true,cleanShutdown:true});
}

async function trial(binary) {
  quiet();
  assert.ok(process.env.NODE_USE_ENV_PROXY!=='1' &&
    ![process.env.NODE_OPTIONS,...process.execArgv].some(s=>/--use[-_]env[-_]proxy/.test(s)));
  const binarySha256=sha(binary);
  const dir=mkdtempSync(join(tmpdir(),'qbit-change-'));
  let node;
  try {
    node=await start(binary,dir);
    const {rpc,port}=node;
    const pass=randomBytes(32).toString('hex');
    const earlier=join(dir,'earlier.dat'), latest=join(dir,'latest.dat');
    function call(refuse,...args) {
      const child=spawnSync(process.execPath,[cli,'--datadir',dir,'--rpcport',String(port),...args],
        {encoding:'utf8',input:pass+'\n',timeout:45000});
      assert.equal(child.status,refuse?1:0);
      assert.ok(!(child.stdout+child.stderr).includes(pass));
      if (!refuse) return JSON.parse(child.stdout);
      assert.equal(child.stdout,'');
      assert.match(child.stderr,/Cannot verify reservations/);
    }
    stage='funding';
    for (const name of ['alice','bob']) await rpc('createwallet',name,false,true,pass);
    const source=call(false,'new','alice').address;
    const to=call(false,'new','bob').address;
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const sync=()=>rpc('syncwithvalidationinterfacequeue');
    await rpc('generatetoaddress',1,source);
    await rpc('generatetoaddress',100,miner);
    await sync();
    const height=await rpc('getblockcount');
    assert.equal(height,101);
    call(false,'backup','alice',earlier);
    const requested=call(false,'request','alice','2.5',latest);
    await rpc('unloadwallet','alice');
    stage='old wallet';
    await rpc('restorewallet','older',earlier);
    const old=rpc.wallet('older');
    const info=await old('getaddressinfo',requested.address);
    assert.ok(info.ismine && info.labels.length===0);
    const before=await old('getqbitbalance');
    assert.ok(before.spendable===50 && before.wallet_locked);
    const spend=(refuse,name,send)=>call(refuse,send?'send':'preview',name,to,'2.5','2',...(send?['--confirm']:[]));
    spend(true,'older',false);
    spend(true,'older',true);
    assert.deepEqual(await old('getqbitbalance'),before);
    assert.deepEqual(await old('getaddressinfo',requested.address),info);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    await rpc('unloadwallet','older');
    stage='current wallet';
    await rpc('restorewallet','current',latest);
    const current=rpc.wallet('current');
    assert.deepEqual(call(false,'requests','current').requests,[requested]);
    const unpaid=async()=>{
      const [entry]=await current('listreceivedbyaddress',0,true,true,requested.address);
      assert.equal(entry.amount,0);
      assert.deepEqual(entry.txids,[]);
    };
    await unpaid();
    const quote=spend(false,'current',false);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    const tx=spend(false,'current',true);
    assert.equal(tx.sent,true);
    assert.deepEqual({...tx,txid:undefined,sent:false},{...quote,txid:undefined});
    assert.deepEqual(await rpc('getrawmempool'),[tx.txid]);
    const raw=await rpc('getrawtransaction',tx.txid,true);
    assert.equal(raw.vout.length,2);
    const payment=raw.vout.find(o=>o.scriptPubKey.address===to);
    const change=raw.vout.find(o=>o!==payment);
    assert.equal(sats(payment.value),250000000);
    assert.equal(sats(change.value),sats(tx.change));
    assert.equal(sats(change.value)+sats(payment.value)+sats(tx.fee),5_000_000_000);
    assert.ok(![to,requested.address,source].includes(change.scriptPubKey.address));
    const target=await current('getaddressinfo',change.scriptPubKey.address);
    assert.ok(target.ismine && target.ischange);
    await rpc('generatetoaddress',1,miner);
    await sync();
    await unpaid();
    assert.deepEqual(call(false,'requests','current').requests,[requested]);
    const balance=await current('getqbitbalance');
    assert.ok(balance.wallet_locked && sats(balance.spendable)===sats(tx.change));
    assert.equal(sats((await rpc.wallet('bob')('getqbitbalance')).spendable),sats(payment.value));
    const network=await rpc('getnetworkinfo');
    assert.ok(network.networkactive===false && network.connections===0);
    assert.equal(await rpc('verifychain',4,0),true);
    const heights=[height,await rpc('getblockcount')];
    assert.equal(await node.shutdown(),0);
    node=undefined;
    const result={result:'pass',binarySha256,node:process.version,completedUTC:new Date().toISOString(),
      heights,unpaidBefore:true,oldPreviewBlocked:true,oldSendBlocked:true,oldCursorUnchanged:true,
      oldPoolEmpty:true,currentPreviewMatches:true,paymentSats:sats(payment.value),feeSats:sats(tx.fee),
      changeSats:sats(change.value),distinctChange:true,requestStillUnpaid:true,locked:true,disconnected:true,
      level4:true,cleanShutdown:true};
    verifyChange(result);
    return result;
  } finally {
    try { if (node) await node.shutdown(); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  try {
    assert.equal(process.argv.length,3);
    console.log(JSON.stringify(await trial(resolve(process.argv[2])),null,2));
  } catch (error) {
    const line=error.stack?.match(/check-request-change\.mjs:(\d+):/)?.[1]??'unknown';
    console.error('Change check failed during '+stage+' at line '+line);
    process.exitCode=1;
  }
}
