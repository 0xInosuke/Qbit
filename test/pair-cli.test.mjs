import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parsePairArgs } from '../core/pair-cli.mjs';

const cli = fileURLToPath(new URL('../core/pair-cli.mjs',import.meta.url));
const call = promisify(execFile);
const ids = ['ab'.repeat(32),'cd'.repeat(32)];
const flags = ['--datadir','/devnet','--rpcport','18443'];

test('pair CLI requires two distinct identifiers, trusted local paths and explicit consent',()=>{
  const relay = parsePairArgs([...flags,'relay',...ids]);
  assert.deepEqual(relay,{mode:'relay',datadir:'/devnet',port:18443,confirm:false,params:ids});
  const params = ['payer','receiver',...ids];
  assert.deepEqual(parsePairArgs([...flags,'--confirm','recover',...params]),
    {...relay,mode:'recover',params,confirm:true});
  for (const tail of [
    ['relay',ids[0]],['relay',ids[0],ids[0]],['relay',ids[0],ids[1].toUpperCase()],
    ['relay',...ids,'extra'],['relay','0'.repeat(10814),ids[1]],['recover',...ids],
    ['recover','../payer','receiver',...ids],['recover','payer','payer',...ids],
    ['--confirm','--confirm','relay',...ids],['--confirm=false','relay',...ids],
    ['--rpcport','1234','relay',...ids],['--host','localhost','relay',...ids],
  ]) assert.throws(()=>parsePairArgs([...flags,...tail]));
  for (const path of ['../lab','//external/folder','/bad\npath']) {
    assert.throws(()=>parsePairArgs(['--datadir',path,'--rpcport','18443','relay',...ids]));
  }
  for (const port of ['0','01','65536','10.0.0.2:42','42x']) {
    assert.throws(()=>parsePairArgs(['--datadir','/devnet','--rpcport',port,'relay',...ids]));
  }
});

test('pair CLI blocks unsafe cookies, never follows redirects and suppresses RPC diagnostics',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'qbit-pair-cli-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const secret = randomBytes(32).toString('hex');
  const requests = [];
  const server = createServer((req,res)=>{
    requests.push([req.url,req.method]);
    if (req.url==='/') res.writeHead(307,{Location:'/other'});
    res.end(secret);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const run = async ()=>{
    const args = [cli,'--datadir',dir,'--rpcport',String(server.address().port),'relay',...ids];
    await assert.rejects(call(process.execPath,args,{timeout:8000}),err=>{
      assert.equal(err.code,1);
      assert.equal(err.stdout,'');
      assert.match(err.stderr,/^Pair operation could not be verified\./);
      assert.ok(!err.stderr.includes(secret));
      return true;
    });
  };
  mkdirSync(join(dir,'regtest'));
  const file = join(dir,'regtest','.cookie');
  const text = '__cookie__:'+secret;
  writeFileSync(file+'.target',text,{mode:0o600});
  symlinkSync(file+'.target',file);
  await run();
  rmSync(file);
  writeFileSync(file,text,{mode:0o600});
  chmodSync(file,0o644);
  await run();
  assert.deepEqual(requests,[]);
  chmodSync(file,0o600);
  await run();
  assert.deepEqual(requests,[['/','POST']]);
});
