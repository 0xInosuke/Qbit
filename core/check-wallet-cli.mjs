// Run the documented CLI against a disposable local lab. No real funds.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from './test-core.mjs';

const cli = fileURLToPath(new URL('./wallet-cli.mjs',import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const sats = value => Math.round(100_000_000 * value);
let stage = 'startup';

async function check(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-cli-'));
  let node;
  try {
    node = await start(binary,dir);
    const {rpc,port} = node;
    const backup = join(dir,'before-change.dat');
    const watch = join(dir,'watch.dat');
    const first = secret(), second = secret(), rotated = secret();
    function run(ok,pass,command,name,...args) {
      const result = spawnSync(process.execPath,[cli,'--datadir',dir,'--rpcport',String(port),command,name,...args],{
        input:pass ? pass+'\n' : '',encoding:'utf8',timeout:60_000,
      });
      if (result.error || result.status !== (ok ? 0 : 1)) throw new Error('CLI status for '+command);
      assert.ok(![first,second,rotated].some(value => (result.stdout+result.stderr).includes(value)));
      if (ok) return JSON.parse(result.stdout);
    }
    const call = (...args) => run(true,...args);
    const reject = (...args) => run(false,...args);
    stage = 'create and reserve';
    call(first,'create','alice');
    call(second,'create','bob');
    const {address:alice} = call(first,'new','alice','Mining');
    const {address:bob} = call(second,'new','bob');
    assert.notEqual(alice,bob);
    const balance = name => call(null,'balance',name);
    assert.equal(balance('alice').reserve,15);
    call(null,'backup','alice',backup);
    reject(null,'backup','alice',backup);
    reject(null,'mine','alice',bob,'1');
    reject(null,'mine','alice',alice,'102');
    assert.equal((await rpc('getblockcount')),0);
    stage = 'first reward and fee preview';
    assert.deepEqual(call(null,'mine','alice',alice,'101'),{height:101,blocks:101});
    assert.equal(balance('alice').spendable,50);
    reject(first,'send','alice',bob,'12.5','2');
    reject(first,'preview','alice',bob,'0.000000001','2');
    reject(first,'preview','alice',bob,'0.00000001','2');
    reject(second,'preview','alice',bob,'12.5','2');
    const preview = call(first,'preview','alice',bob,'12.5','2');
    assert.equal(preview.sent,false);
    assert.equal(balance('alice').wallet_locked,true);
    assert.equal(balance('alice').reserve,15);
    assert.deepEqual(await rpc('getrawmempool'),[]);
    stage = 'confirmed payment';
    const firstTx = call(first,'send','alice',bob,'12.5','2','--confirm');
    assert.equal(firstTx.sent,true);
    assert.equal(firstTx.fee,preview.fee);
    assert.equal(firstTx.change,preview.change);
    assert.equal(balance('alice').wallet_locked,true);
    assert.equal(balance('alice').reserve,14);
    assert.equal(call(null,'mine','bob',bob,'1').height,102);
    assert.equal(balance('bob').spendable,12.5);
    const tx = await rpc('getrawtransaction',firstTx.txid,true,await rpc('getblockhash',102));
    const changeAddress = tx.vout.find(item => item.scriptPubKey.address !== bob).scriptPubKey.address;
    assert.notEqual(changeAddress,alice);
    stage = 'watch-only export';
    await rpc.wallet('alice')('exportwatchonlywallet',watch);
    await rpc('restorewallet','watch',watch);
    const observer = rpc.wallet('watch');
    assert.equal((await observer('getwalletinfo')).private_keys_enabled,false);
    // At height 102 Alice's second coinbase has also matured.
    assert.equal(sats((await observer('getbalances')).mine.trusted),sats(firstTx.change)+50e8);
    await assert.rejects(observer('getnewqbitaddress'),e => e.code === -4);
    await rpc('unloadwallet','watch');
    stage = 'restore change from an earlier backup';
    await rpc('unloadwallet','alice');
    call(null,'restore','recovered',backup);
    assert.equal(sats(balance('recovered').spendable),sats(firstTx.change)+50e8);
    assert.equal(balance('recovered').reserve,14);
    const next = call(first,'new','recovered');
    assert.ok(![alice,changeAddress].includes(next.address));
    const recovered = rpc.wallet('recovered');
    stage = 'passphrase change and relock';
    await recovered('walletpassphrasechange',first,rotated);
    await rpc('unloadwallet','recovered');
    call(null,'load','recovered');
    reject(first,'new','recovered');
    assert.equal(balance('recovered').wallet_locked,true);
    stage = 'spend restored change with no change output';
    const reward = (await recovered('listunspent')).find(c => c.amount === 50);
    assert.equal(await recovered('lockunspent',false,[{txid:reward.txid,vout:reward.vout}]),true);
    assert.equal(balance('recovered').spendable,firstTx.change);
    const exact = ((sats(firstTx.change) - 1412 * 2) / 1e8).toFixed(8);
    const paid = call(rotated,'send','recovered',bob,exact,'2','--confirm');
    assert.equal(paid.change,0);
    assert.equal(paid.vsize,1412);
    assert.equal(sats(paid.fee),2824);
    assert.equal(balance('recovered').reserve,13);
    assert.equal(balance('recovered').wallet_locked,true);
    assert.equal(call(null,'mine','bob',bob,'1').height,103);
    const finalPayment = await rpc('getrawtransaction',paid.txid,true,await rpc('getblockhash',103));
    assert.equal(finalPayment.vin[0].txid,firstTx.txid);
    assert.equal(finalPayment.vout.length,1);
    assert.equal(balance('recovered').spendable,50);
    assert.equal(balance('recovered').locked,50);
    assert.equal(sats(balance('bob').spendable)+sats(firstTx.fee)+sats(paid.fee),50*1e8);
    assert.equal(await rpc('verifychain',4,0),true);
    assert.equal(await node.shutdown(),0);
    node = null;
    console.log(JSON.stringify({
      cli:true,protectedInput:true,explicitSendConfirmed:true,previewPreservedReserve:true,
      watchOnlyExport:true,restoredLaterChange:true,skippedUsedChange:true,passphraseChanged:true,
      autoRelocked:true,noChangeVsize:paid.vsize,noChangeFeeSats:sats(paid.fee),height:103,verifyChainLevel4:true,
    },null,2));
  } finally {
    try { if (node) await node.shutdown(); } finally { rmSync(dir,{recursive:true,force:true}); }
  }
}
if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node core/check-wallet-cli.mjs /path/to/qbitd-lab');
  try { await check(resolve(process.argv[2])); }
  catch (error) {
    const line = error.stack?.match(/check-wallet-cli\.mjs:(\d+):\d+/)?.[1];
    console.error('CLI check failed during '+stage+' at line '+line+(Number.isInteger(error.code) ? ' RPC '+error.code : ''));
    process.exitCode = 1;
  }
}
