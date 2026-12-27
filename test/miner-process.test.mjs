import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startMiner } from '../lab/miner-process.mjs';

const spawned = tracingChannel('child_process.spawn').end;

// The disposable executable implements just the loopback readiness probes.
// A real qbitd-p2p run belongs to the independent lab exercise.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'qbit-miner-'));
  const binary = join(root,'miner.mjs');
  const nodes = [];
  t.after(async ()=>{
    await Promise.all(nodes.map(n=>n.shutdown()));
    rmSync(root,{recursive:true,force:true});
  });
  writeFileSync(binary,`#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const option = name => process.argv.find(s=>s.startsWith('-'+name+'=')).slice(name.length+2);
const results = {
  getnetworkinfo: {networkactive:true,version:320100},
  getblockchaininfo: {chain:'regtest',pruned:false},
  getblockhash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  help: 'getnewqbitaddress ()',
  identity: option('qbitport'),
};
createServer(async (req,res)=>{
  let body = '';
  for await (const chunk of req) body += chunk;
  const {id,method} = JSON.parse(body);
  res.end(JSON.stringify({jsonrpc:'2.0',id,result:results[method]}));
}).listen(Number(option('rpcport')),'127.0.0.1');
`,{mode:0o700});
  return async port=>{
    const data = join(root,'node-'+port);
    mkdirSync(join(data,'regtest'),{recursive:true});
    writeFileSync(join(data,'regtest','.cookie'),'__cookie__:'+randomBytes(32).toString('hex'),{mode:0o600});
    const node = await startMiner(binary,data,port);
    nodes.push(node);
    return {...node,cookie:join(data,'regtest','.cookie')};
  };
}

test('only the selected miner receives the one-shot failure signal',async t=>{
  const launch = fixture(t);
  const subscribed = spawned.hasSubscribers;
  const results = await Promise.allSettled([launch(21101),launch(21102)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const [a,b] = results.map(r=>r.value);
  assert.equal(spawned.hasSubscribers,subscribed);
  assert.equal(await a.rpc('identity'),'21101');
  const killed = a.killForTest();
  await assert.rejects(a.killForTest(),/already stopping or stopped/);
  assert.equal(await killed,'SIGKILL');
  assert.equal(existsSync(a.cookie),false);
  assert.equal(existsSync(b.cookie),true);
  assert.equal(await b.rpc('identity'),'21102');
  await b.shutdown();
  await assert.rejects(b.killForTest(),/already stopping or stopped/);
});

test('a shared RPC file cancels fault injection and leaves the miner live',async t=>{
  const miner = await fixture(t)(21103);
  linkSync(miner.cookie,miner.cookie+'.copy');
  await assert.rejects(miner.killForTest(),/Unexpected miner cookie/);
  assert.equal(await miner.rpc('identity'),'21103');
});

test('a second launch in the same lab receives a fresh credential',async t=>{
  const launch = fixture(t);
  const first = await launch(21104);
  const previous = readFileSync(first.cookie);
  assert.equal(await first.killForTest(),'SIGKILL');
  assert.equal(existsSync(first.cookie),false);
  const second = await launch(21104);
  assert.ok(!readFileSync(second.cookie).equals(previous));
  assert.equal(await second.rpc('identity'),'21104');
});

test('startup rejection releases the diagnostic subscription',async t=>{
  const launch = fixture(t);
  const subscribed = spawned.hasSubscribers;
  await assert.rejects(launch(0),/Invalid loopback profile/);
  assert.equal(spawned.hasSubscribers,subscribed);
});
