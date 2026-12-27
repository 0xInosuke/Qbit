// Test an actual terminal-selected address on a disconnected node. Both
// viewer links and all wallet secrets remain in this temporary process tree.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { start } from '../core/test-core.mjs';
import { quiet } from '../wallet/server.mjs';

const script=fileURLToPath(new URL('../wallet/server.mjs',import.meta.url));
let stage='start';

async function viewer(dir,port,address,amount,inspect) {
  const child=spawn(process.execPath,[script,'--datadir',dir,'--rpcport',String(port),
    '--wallet','receiver','--receive',address,'--amount',amount],
    {stdio:['ignore','pipe','ignore']});
  const done=once(child,'exit');
  const timeout=setTimeout(()=>child.kill('SIGKILL'),60000);
  try {
    let link;
    for await (const line of createInterface({input:child.stdout})) {
      if (line.startsWith('http://')) {
        link=new URL(line);
        break;
      }
    }
    if (!inspect) {
      assert.ok(!link);
      assert.deepEqual(await done,[1,null]);
      return;
    }
    assert.ok(link && link.hostname==='127.0.0.1' && link.pathname==='/' && !link.search &&
      /^#session=[a-f0-9]{64}$/.test(link.hash));
    const token=link.hash.slice('#session='.length);
    const get=async(path='/api',expected=200,auth=true)=>{
      const result=await fetch(link.origin+path,{headers:auth?{Authorization:'Bearer '+token}:{},
        signal:AbortSignal.timeout(15000),redirect:'error'});
      assert.equal(result.status,expected);
      const text=await result.text();
      assert.ok(!text.includes(token) && !/cookie|passphrase|walletname|privatekey|scriptPubKey|witness_program|"hex"/i.test(text));
      return JSON.parse(text);
    };
    await get('/api',401,false);
    await get('/api?amount=1',404);
    await get('/api?receive='+address,404);
    await inspect(get);
  } finally {
    if (child.exitCode===null) child.kill('SIGINT');
    const status=await done;
    clearTimeout(timeout);
    assert.deepEqual(status,[inspect?0:1,null]);
  }
}

async function run(binary) {
  quiet();
  if (process.env.NODE_USE_ENV_PROXY==='1'||[process.env.NODE_OPTIONS,...process.execArgv]
      .some(flag=>/--use[-_]env[-_]proxy/.test(flag))) throw new Error('Disable environment proxies');
  const dir=mkdtempSync(join(tmpdir(),'qbit-receive-session-'));
  let node;
  try {
    node=await start(resolve(binary),dir);
    const {rpc,port}=node;
    async function create(name) {
      const secret=randomBytes(32).toString('hex');
      await rpc('createwallet',name,false,true,secret);
      const call=rpc.wallet(name);
      return async(method,...params)=>{
        await call('walletpassphrase',secret,30);
        try { return await call(method,...params); }
        finally {await call('walletlock');}
      };
    }
    stage='funding';
    const sender=await create('sender'),receiver=await create('receiver');
    const source=await sender('getnewqbitaddress');
    const target=await receiver('getnewqbitaddress');
    const other=await receiver('getnewqbitaddress');
    const {address:miner}=await rpc('decodescript','0014'+randomBytes(20).toString('hex'));
    const sync=()=>rpc('syncwithvalidationinterfacequeue');
    await rpc('generatetoaddress',3,source);
    await rpc('generatetoaddress',100,miner);
    await sync();
    stage='foreign address';
    await viewer(dir,port,source,'2.5');
    stage='new request';
    const events=[];
    const inventory=async()=>[await rpc('getbestblockhash'),await rpc('getrawmempool',false,true),
      await rpc.wallet('receiver')('getqbitbalance')];
    await viewer(dir,port,target,'2.50000000',async get=>{
      async function check(status,confirmed,pending,outputs) {
        const before=await inventory();
        const s=await get();
        const r=s.receive;
        assert.deepEqual([s.walletLocked,s.stale,s.peers],[true,false,0]);
        assert.equal(r.address,target);
        assert.deepEqual([r.expectedSats,r.status,r.confirmedSats,r.pendingSats,r.payments.length],
          [250000000,status,confirmed,pending,outputs]);
        assert.deepEqual(await inventory(),before);
        events.push({height:s.height,status,confirmed,pending,outputs});
        return s;
      }
      await check('waiting',0,0,0);
      stage='same amount at different address';
      const unrelated=await sender('sendqbit',other,2.5,2);
      await sync();
      const waiting=await check('waiting',0,0,0);
      assert.equal(waiting.receipts[0].txid,unrelated.txid);
      assert.equal(waiting.pendingSats,250000000);
      stage='exact payment';
      const paid=await sender('sendqbit',target,2.5,2);
      await sync();
      const pending=await check('pending',0,250000000,1);
      assert.equal(pending.receive.payments[0].txid,paid.txid);
      assert.equal(pending.pendingSats,500000000);
      stage='wallet unavailable';
      await rpc('unloadwallet','receiver');
      const stale=await get();
      assert.ok(stale.stale && stale.walletLocked===null && !('receive' in stale) &&
        !JSON.stringify(stale).includes(target));
      await rpc('loadwallet','receiver');
      await sync();
      await check('pending',0,250000000,1);
      stage='confirmed';
      await rpc('generatetoaddress',1,miner);
      await sync();
      const confirmed=await check('confirmed',250000000,0,1);
      assert.equal(confirmed.receive.payments[0].txid,paid.txid);
      assert.equal(confirmed.spendableSats,500000000);
      stage='duplicate payments';
      const another=await sender('sendqbit',target,2.5,2);
      await sync();
      await check('review',250000000,250000000,2);
      await rpc('generatetoaddress',1,miner);
      await sync();
      const multiple=await check('review',500000000,0,2);
      assert.deepEqual(multiple.receive.payments.map(p=>p.txid).sort(),[paid.txid,another.txid].sort());
    });
    stage='amount mismatch';
    await viewer(dir,port,other,'2.50000001',async get=>{
      const {receive:r}=await get();
      assert.deepEqual([r.status,r.confirmedSats,r.expectedSats,r.payments.length],['review',250000000,250000001,1]);
    });
    assert.equal((await rpc.wallet('receiver')('getwalletinfo')).unlocked_until,0);
    assert.equal(await rpc('verifychain',4,0),true);
    return {result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      binarySha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
      events,foreignRefused:true,queryOverrideDenied:true,unrelatedExcluded:true,receiverLocked:true,
      staleAddressRemoved:true,oneSatMismatchReviewed:true,unchangedOnRead:true,level4:true};
  } finally {
    try { if (node) assert.equal(await node.shutdown(),0); }
    finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

try {
  assert.equal(process.argv.length,3);
  console.log(JSON.stringify(await run(process.argv[2]),null,2));
} catch {
  console.error('Receiving session check failed during '+stage);
  process.exitCode=1;
}
