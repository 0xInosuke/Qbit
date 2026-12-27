// Exercise the standalone CLI against an already-running node. Capture its
// private link in memory only. No terminal output, RPC secrets or paths are saved.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fixture } from '../wallet/demo.mjs';

async function observe(lab,port,prior) {
  const script=fileURLToPath(new URL('../wallet/server.mjs',import.meta.url));
  const child=spawn(process.execPath,[script,'--datadir',lab.datadir,'--rpcport',String(lab.port),
    '--wallet','receiver',...(port?['--port',port]:[])],{stdio:['ignore','pipe','ignore']});
  const done=once(child,'exit');
  const timeout=setTimeout(()=>child.kill('SIGKILL'),30_000);
  try {
    const lines=createInterface({input:child.stdout});
    let link;
    for await (const line of lines) {
      if (line.startsWith('http://')) {
        link=new URL(line);
        break;
      }
    }
    assert.ok(link && link.hostname==='127.0.0.1' && link.pathname==='/' && !link.search);
    assert.ok(/^#session=[a-f0-9]{64}$/.test(link.hash));
    const token=link.hash.slice('#session='.length);
    if (prior) assert.ok(prior!==token && link.port===port);
    const get=key=>fetch(link.origin+'/api',{headers:{Authorization:'Bearer '+key},
      signal:AbortSignal.timeout(10000),redirect:'error'});
    if (prior) {
      const denied=await get(prior);
      assert.equal(denied.status,401);
      await denied.text();
    }
    const response=await get(token);
    assert.equal(response.status,200);
    const s=await response.json();
    assert.deepEqual([s.height,s.spendableSats,s.pendingSats,s.walletLocked,s.stale],[103,700000000,250000000,true,false]);
    assert.deepEqual(s.receipts.map(r=>r.txid).sort(),[lab.first,lab.second].sort());
    return {port:link.port,token};
  } finally {
    if (child.exitCode===null) child.kill('SIGINT');
    const result=await done;
    clearTimeout(timeout);
    assert.deepEqual(result,[0,null]);
  }
}

async function run() {
  assert.equal(process.argv.length,3);
  const lab=await fixture(process.argv[2]);
  try {
    const inventory=()=>lab.reader.wallet('getqbitbalance');
    const audit=async()=>[await lab.rpc('getbestblockhash'),await lab.rpc('getrawmempool',false,true),
      await inventory(),(await lab.rpc('listwallets')).sort()];
    const before=await audit();
    const initial=await observe(lab);
    assert.deepEqual(await audit(),before);
    await observe(lab,initial.port,initial.token);
    assert.deepEqual(await audit(),before);
    assert.equal((await lab.rpc.wallet('receiver')('getwalletinfo')).unlocked_until,0);
    return {result:'pass',completedUTC:new Date().toISOString(),sessions:2,samePort:true,
      previousLinkRejected:true,nodeStillRunning:true,unchangedWalletPoolAndTip:true,receiverLocked:true};
  } finally { await lab.close(); }
}

try { console.log(JSON.stringify(await run(),null,2)); }
catch {
  console.error('Private wallet session check failed');
  process.exitCode=1;
}
