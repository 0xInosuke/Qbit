import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,chmodSync,copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMesh } from '../lab/create-mesh.mjs';
import { startP2P,waitFor } from '../core/p2p-node.mjs';
import { startWireLink } from '../core/wire-links.mjs';

test('native P2P harness rejects ambiguous, aliased or excessive loopback ports before spawn',async()=>{
  const port=4711;
  for (const options of [
    {port:0},{port:65536},{port:1.5},{port:'4711'},{port,peers:[port]},
    {port,peers:[1,1]},{port,peers:[1,2,3,4,5]},{port,peers:['10.1.0.1:4711']},
  ]) await assert.rejects(startP2P('/never/launched','/never/created',options),/Invalid loopback profile/);
});

test('native peer readiness waits for observations and propagates RPC failures',async()=>{
  let calls=0;
  assert.equal(await waitFor('probe',async()=>++calls===2 && 7,2000),7);
  await assert.rejects(waitFor('probe',async()=>false,1),/Timed out/);
  await assert.rejects(waitFor('probe',async()=>{throw new Error('protocol error');}),/protocol error/);
});

test('wire transport refuses an unconfigured hub and invalid local or remote credentials before binding',async t=>{
  const root=mkdtempSync(join(tmpdir(),'qbit-wire-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const directory=join(root,'link');
  const hosts=['10.17.17.1','10.17.17.2','10.17.17.3'];
  createMesh(directory,hosts);
  const a=join(directory,'A');
  for (const hub of ['example.invalid','127.0.0.1','10.17.17.4','::1',undefined]) {
    await assert.rejects(startWireLink(a,hub),/outside pinned links/);
  }
  const key=join(a,'self.key');
  chmodSync(key,0o644);
  await assert.rejects(startWireLink(a,hosts[1]),/permissions/);
  chmodSync(key,0o600);
  copyFileSync(join(a,'peer-1.crt'),join(a,'peer-0.crt'));
  await assert.rejects(startWireLink(a,hosts[1]),/certificate/);
});
