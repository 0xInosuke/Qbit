import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSet,verifySet,copySet} from '../wallet/backup-set.mjs';
import {listReservations,reserve} from '../wallet/reservations.mjs';
import {readRequests} from '../wallet/requests.mjs';

const rejected={message:'Cannot create, verify or copy this wallet backup set'};
const hash=data=>createHash('sha256').update(data).digest('hex');
const mkdir=path=>fs.mkdirSync(path,{mode:0o700});
const address=letter=>'qbcrt1z'+letter.repeat(58);
const first={address:address('p'),expectedSats:1,id:'ab'.repeat(16)};
const other={address:address('q'),expectedSats:10,id:'cd'.repeat(16)};
const last={address:address('z'),expectedSats:21_000_000*100_000_000,id:'ef'.repeat(16)};
const requests=[first,last],reservations=[first,other,last];
const label=r=>'qbit-request:v1:'+r.id+':'+r.expectedSats;
const payload=Buffer.from([0,1,2,255,0,77,99,6,1]);

function fixture(t) {
  const home=fs.mkdtempSync(join(tmpdir(),'qbit-set-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=join(home,'data'),dir=join(home,'backup'),copy=join(home,'fresh');
  mkdir(root);
  mkdir(copy);
  for (const r of [other,last,first]) reserve(root,r);
  const state={backups:0,unlocked:0,own:[last,first]};
  const wallet=async(method,arg)=>{
    switch (method) {
      case 'getwalletinfo':
        return {walletname:'receiver',blank:true,descriptors:true,private_keys_enabled:true,
          scanning:false,unlocked_until:state.unlocked};
      case 'listreceivedbyaddress':
        return state.own.map(r=>({address:r.address,label:label(r)}));
      case 'getaddressinfo': {
        const record=state.own.find(r=>r.address===arg);
        if (!record) return {address:arg,ismine:false};
        const program='ff'.repeat(32);
        return {address:arg,ismine:true,ischange:false,iswatchonly:false,iswitness:true,
          witness_version:2,witness_program:program,scriptPubKey:'5220'+program,labels:[label(record)]};
      }
      case 'backupwallet':
        state.backups++;
        fs.writeFileSync(arg,payload,{flag:'wx',mode:0o600});
        return state.afterWrite?.(arg);
      default: assert.fail('Unexpected wallet operation');
    }
  };
  return {home,root,dir,copy,state,wallet,manifest:join(dir,'manifest.json'),database:join(dir,'wallet.dat'),
    book:join(dir,'qbit-requests'),create:()=>createSet(wallet,root,dir)};
}

test('backup sets bind the exact wallet bytes, all reservations and the sorted owned addresses',async t=>{
  const {dir,manifest,database,book,copy,create,state,wallet}=fixture(t);
  const encoded=JSON.stringify({version:1,walletBytes:payload.length,walletSha256:hash(payload),
    reservations,addresses:requests.map(r=>r.address)})+'\n';
  const fingerprint=hash(encoded);
  const expected={fingerprint,requests,reservations};
  assert.deepEqual(await create(),expected);
  assert.deepEqual(fs.readdirSync(dir).sort(),['manifest.json','qbit-requests','wallet.dat']);
  assert.equal(fs.readFileSync(manifest,'utf8'),encoded);
  assert.deepEqual(fs.readFileSync(database),payload);
  for (const path of [dir,book]) assert.equal(fs.statSync(path).mode&0o7777,0o700);
  for (const path of [manifest,database]) assert.equal(fs.statSync(path).mode&0o7777,0o600);
  assert.deepEqual(verifySet(dir,fingerprint),expected);
  assert.deepEqual(copySet(dir,fingerprint,copy),expected);
  assert.deepEqual(fs.readdirSync(copy).sort(),['qbit-requests','wallet.dat']);
  assert.deepEqual(await readRequests(wallet,copy),requests);
  assert.deepEqual(listReservations(copy),reservations);
  for (const item of ['wallet.dat',...reservations.map(r=>'qbit-requests/'+r.address+'.json')]) {
    const src=join(dir,item),dst=join(copy,item);
    assert.notEqual(fs.statSync(src).ino,fs.statSync(dst).ino);
    assert.deepEqual(fs.readFileSync(src),fs.readFileSync(dst));
  }
  fs.writeFileSync(join(copy,'wallet.dat'),'changed');
  assert.deepEqual(verifySet(dir,fingerprint),expected);
  assert.equal(state.backups,1);
});

test('the external backup fingerprint is mandatory and mismatch never populates a fresh root',async t=>{
  const {create,dir,copy}=fixture(t);
  const {fingerprint}=await create();
  for (const pin of [null,undefined,Buffer.from(fingerprint),fingerprint.toUpperCase(),fingerprint+'\n',
    '0'.repeat(64),fingerprint.substring(1),{toString:()=>fingerprint}]) {
    assert.throws(()=>verifySet(dir,pin),rejected);
    assert.throws(()=>copySet(dir,pin,copy),rejected);
    assert.deepEqual(fs.readdirSync(copy),[]);
  }
});

test('noncanonical manifests and invalid wallet membership fail even with a matching digest',async t=>{
  const {create,dir,manifest}=fixture(t);
  await create();
  const raw=fs.readFileSync(manifest,'utf8'),original=JSON.parse(raw);
  const edit=fields=>JSON.stringify({...original,...fields})+'\n';
  for (const text of [raw.trimEnd(),raw+'\n',raw.replace('"version":1','"version":1,"version":1'),
    edit({version:2}),edit({extra:'metadata'}),edit({walletBytes:1}),edit({walletSha256:'0'.repeat(64)}),
    edit({reservations:requests}),edit({reservations:[...reservations].reverse()}),
    edit({addresses:[]}),edit({addresses:[last.address,first.address]}),edit({addresses:[first.address,first.address]}),
    edit({addresses:[address('g')]}),'{']) {
    fs.writeFileSync(manifest,text);
    assert.throws(()=>verifySet(dir,hash(text)),rejected);
  }
});

test('oversized, empty and damaged wallet or manifest files are never restored',async t=>{
  const {create,dir,copy,database,manifest}=fixture(t);
  const {fingerprint}=await create();
  for (const [file,limit] of [[database,64*1024*1024],[manifest,1024*1024]]) {
    const before=fs.readFileSync(file);
    for (const size of [0,limit+1]) {
      fs.truncateSync(file,size);
      assert.throws(()=>verifySet(dir,fingerprint),rejected);
      assert.throws(()=>copySet(dir,fingerprint,copy),rejected);
    }
    const damaged=Buffer.from(before);
    damaged[0]^=1;
    fs.writeFileSync(file,damaged);
    assert.throws(()=>copySet(dir,fingerprint,copy),rejected);
    assert.deepEqual(fs.readdirSync(copy),[]);
    fs.writeFileSync(file,before);
  }
  assert.equal(verifySet(dir,fingerprint).fingerprint,fingerprint);
});

test('backup verification requires the complete book, including unrelated wallet reservations',async t=>{
  const {create,dir,copy,book,home}=fixture(t);
  const {fingerprint}=await create();
  const saved=join(home,'saved');
  fs.renameSync(join(book,other.address+'.json'),saved);
  assert.throws(()=>verifySet(dir,fingerprint),rejected);
  reserve(dir,{...other,expectedSats:99});
  assert.throws(()=>copySet(dir,fingerprint,copy),rejected);
  assert.deepEqual(fs.readdirSync(copy),[]);
});

test('backup readers reject unexpected entries, untrusted modes, hard links and symbolic links',async t=>{
  const {create,home,dir,manifest,database,book}=fixture(t);
  const {fingerprint}=await create();
  const refused=()=>assert.throws(()=>verifySet(dir,fingerprint),rejected);
  const extra=join(dir,'extra');
  fs.writeFileSync(extra,'');
  refused();
  fs.unlinkSync(extra);
  const alias=join(home,'alias');
  const record=join(book,other.address+'.json');
  for (const item of [manifest,database,record]) {
    fs.linkSync(item,alias);
    refused();
    fs.unlinkSync(alias);
  }
  for (const item of [dir,manifest,database,book,record]) {
    const mode=fs.statSync(item).mode&0o7777;
    fs.chmodSync(item,mode|0o040);
    refused();
    fs.chmodSync(item,mode);
    fs.renameSync(item,alias);
    fs.symlinkSync(alias,item);
    refused();
    fs.unlinkSync(item);
    fs.renameSync(alias,item);
  }
  assert.equal(verifySet(dir,fingerprint).fingerprint,fingerprint);
});

test('creating a set requires a locked wallet and at least one managed request',async t=>{
  const {create,dir,state}=fixture(t);
  state.unlocked=1;
  await assert.rejects(create(),rejected);
  state.unlocked=0;
  state.own=[];
  await assert.rejects(create(),rejected);
  assert.equal(state.backups,0);
  assert.equal(fs.existsSync(dir),false);
});

test('backup and copy refuse overlapping, preexisting and unsafe destinations',async t=>{
  const {home,root,dir,copy,wallet,create}=fixture(t);
  const weak=join(home,'weak'),alias=join(home,'link');
  mkdir(weak);
  fs.chmodSync(weak,0o755);
  fs.symlinkSync(root,alias);
  const inside=join(root,'qbit-requests','incompatible');
  for (const path of [root,alias,home,copy,inside,join(weak,'new'),join(alias,'new'),'relative',dir+'/']) {
    await assert.rejects(createSet(wallet,root,path),rejected);
  }
  assert.equal(fs.existsSync(inside),false);
  const {fingerprint}=await create();
  await assert.rejects(create(),rejected);
  for (const path of [weak,alias,home,dir,join(dir,'qbit-requests'),join(home,'missing'),root])
    assert.throws(()=>copySet(dir,fingerprint,path),rejected);
  const protectedFile=join(copy,'sentinel');
  fs.writeFileSync(protectedFile,'existing');
  assert.throws(()=>copySet(dir,fingerprint,copy),rejected);
  assert.equal(fs.readFileSync(protectedFile,'utf8'),'existing');
  assert.deepEqual(fs.readdirSync(copy),['sentinel']);
});

test('racing backup calls publish exactly one set under a fresh name',async t=>{
  const {create,dir,state}=fixture(t);
  const results=await Promise.allSettled([create(),create(),create()]);
  assert.equal(state.backups,1);
  assert.equal(results.filter(r=>r.status==='rejected').length,2);
  const winner=results.find(r=>r.status==='fulfilled').value;
  assert.deepEqual(verifySet(dir,winner.fingerprint),winner);
});

test('changes to another wallet reservation or this wallet during backup prevent publication',async t=>{
  for (const change of ['book','requests','lock','exception']) {
    const {create,root,manifest,state,dir}=fixture(t);
    state.afterWrite=()=>{
      if (change==='book') reserve(root,{...other,address:address('g'),id:'aa'.repeat(16)});
      if (change==='requests') state.own=[first];
      if (change==='lock') state.unlocked=42;
      if (change==='exception') throw new Error('sensitive diagnostics');
    };
    await assert.rejects(create(),rejected);
    assert.ok(fs.existsSync(dir));
    assert.equal(fs.existsSync(manifest),false);
    await assert.rejects(create(),rejected);
    assert.equal(state.backups,1);
  }
});

test('incomplete manifest writes cannot be verified or replaced by another backup',async t=>{
  const {dir,manifest,create}=fixture(t);
  const write=fs.writeFileSync;
  const failed=t.mock.method(fs,'writeFileSync',(fd,...args)=>{
    if (typeof fd==='number' && fs.readlinkSync('/proc/self/fd/'+fd)===manifest) {
      fs.writeSync(fd,'{');
      throw new Error('injected failure');
    }
    return write(fd,...args);
  });
  try { await assert.rejects(create(),rejected); }
  finally { failed.mock.restore(); }
  assert.equal(fs.readFileSync(manifest,'utf8'),'{');
  assert.throws(()=>verifySet(dir,hash('{')),rejected);
  await assert.rejects(create(),rejected);
});

test('an interrupted reservation copy preserves the partial book and can restart in a fresh root',async t=>{
  const {home,dir,copy,book,database,create}=fixture(t);
  const result=await create();
  const target=join(copy,'qbit-requests');
  const complete=first.address+'.json',partial=other.address+'.json';
  const write=fs.writeFileSync;
  const failed=t.mock.method(fs,'writeFileSync',(fd,...args)=>{
    if (typeof fd==='number' && fs.readlinkSync('/proc/self/fd/'+fd)===join(target,partial)) {
      fs.writeSync(fd,'{');
      throw new Error('interrupted reservation write');
    }
    return write(fd,...args);
  });
  try { assert.throws(()=>copySet(dir,result.fingerprint,copy),rejected); }
  finally { failed.mock.restore(); }

  const checkPartial=()=>{
    assert.deepEqual(fs.readdirSync(copy),['qbit-requests']);
    assert.deepEqual(fs.readdirSync(target).sort(),[complete,partial]);
    assert.deepEqual(fs.readFileSync(join(target,complete)),fs.readFileSync(join(book,complete)));
    assert.equal(fs.readFileSync(join(target,partial),'utf8'),'{');
  };
  checkPartial();
  assert.throws(()=>copySet(dir,result.fingerprint,copy),rejected);
  checkPartial();
  assert.deepEqual(verifySet(dir,result.fingerprint),result);

  const retry=join(home,'retry');
  mkdir(retry);
  assert.deepEqual(copySet(dir,result.fingerprint,retry),result);
  assert.deepEqual(fs.readFileSync(join(retry,'wallet.dat')),fs.readFileSync(database));
  assert.deepEqual(listReservations(retry),reservations);
});

test('copy rechecks written bytes, preserves the source and refuses to reuse a partial target',async t=>{
  const {dir,copy,create}=fixture(t);
  const result=await create();
  const write=fs.writeFileSync;
  const failed=t.mock.method(fs,'writeFileSync',(fd,data,...args)=>{
    if (typeof fd==='number' && fs.readlinkSync('/proc/self/fd/'+fd)===join(copy,'wallet.dat')) {
      data=Buffer.from(data);
      data[0]^=1;
    }
    return write(fd,data,...args);
  });
  try { assert.throws(()=>copySet(dir,result.fingerprint,copy),rejected); }
  finally { failed.mock.restore(); }
  assert.notDeepEqual(fs.readFileSync(join(copy,'wallet.dat')),payload);
  assert.throws(()=>copySet(dir,result.fingerprint,copy),rejected);
  assert.deepEqual(verifySet(dir,result.fingerprint),result);
});
