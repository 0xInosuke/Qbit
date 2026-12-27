import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {listReservations,lookup,reserve,validateRoot} from '../wallet/reservations.mjs';

const data={address:'qbcrt1z'+'q'.repeat(58),expectedSats:1,id:'ce'.repeat(16)};
const second={address:'qbcrt1z'+'p'.repeat(58),expectedSats:21_000_000*100_000_000,id:'ef'.repeat(16)};
const refused=fn=>assert.throws(fn,{message:'Cannot verify or reserve this receiving address'});
function fixture(t) {
  const home=fs.mkdtempSync(join(tmpdir(),'qbit-request-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=join(home,'lab');
  fs.mkdirSync(root,{mode:0o700});
  const book=join(root,'qbit-requests');
  return {home,root,book,path:join(book,data.address+'.json')};
}

test('reservations preserve exact amounts, enforce private modes and never overwrite',t=>{
  const {root,book,path}=fixture(t);
  validateRoot(root);
  assert.equal(lookup(root,data.address),null);
  assert.deepEqual(listReservations(root),[]);
  assert.deepEqual(fs.readdirSync(root),[]);
  const result=reserve(root,data);
  assert.deepEqual(result,data);
  result.expectedSats=23;
  const original=fs.readFileSync(path);
  assert.equal(fs.statSync(book).mode&0o7777,0o700);
  assert.equal(fs.statSync(path).mode&0o7777,0o600);
  assert.equal(lookup(root,second.address),null);
  assert.deepEqual(lookup(root,data.address),data);
  refused(()=>reserve(root,data));
  refused(()=>reserve(root,{...data,id:second.id,expectedSats:2000}));
  assert.deepEqual(fs.readFileSync(path),original);
  reserve(root,second);
  assert.deepEqual(lookup(root,second.address),second);
  assert.deepEqual(listReservations(root),[second,data]);
  assert.deepEqual(fs.readdirSync(book).sort(),[second.address+'.json',data.address+'.json']);
});

test('reservations fail closed when descriptor paths cannot be resolved',t=>{
  const {root}=fixture(t);
  const stat=fs.statSync;
  const failure=t.mock.method(fs,'statSync',path=>{
    if (path.startsWith('/proc/self/fd/')) throw Object.assign(new Error('Missing procfs'),{code:'ENOENT'});
    return stat(path);
  });
  try {
    refused(()=>validateRoot(root));
    refused(()=>lookup(root,data.address));
    refused(()=>listReservations(root));
    refused(()=>reserve(root,data));
  } finally { failure.mock.restore(); }
  assert.deepEqual(fs.readdirSync(root),[]);
});

test('the reservation inventory refuses foreign names, symlinks and incomplete records in any position',t=>{
  const {root,book,path}=fixture(t);
  reserve(root,second);
  const extra=join(book,'note');
  fs.writeFileSync(extra,'',{mode:0o600});
  refused(()=>listReservations(root));
  fs.unlinkSync(extra);
  fs.symlinkSync(path+'.absent',path);
  refused(()=>listReservations(root));
  fs.unlinkSync(path);
  fs.writeFileSync(path,'{}',{mode:0o600});
  refused(()=>listReservations(root));
  assert.deepEqual(lookup(root,second.address),second);
});

test('the reservation inventory stops at entry 4097 before reading any records',t=>{
  const {root}=fixture(t);
  reserve(root,data);
  let count=0,closed=false;
  const entries=t.mock.method(fs,'opendirSync',()=>({
    readSync(){
      const suffix=(count++).toString(2).replaceAll('0','q').replaceAll('1','p');
      if (count>4097) return null;
      return {name:'qbcrt1z'+suffix.padStart(58,'q')+'.json'};
    },
    closeSync(){closed=true;}
  }));
  try { refused(()=>listReservations(root)); }
  finally { entries.mock.restore(); }
  assert.equal(count,4097);
  assert.ok(closed);
});

test('reservations reject extra fields, getters, proxies and invalid values before creating a book',t=>{
  const {root}=fixture(t);
  let calls=0;
  const accessor={...data,get id(){calls++;return data.id;}};
  const proxy=new Proxy(data,{getPrototypeOf(){calls++;return Object.prototype;}});
  for (const value of [null,[],{},new String('request'),{...data,label:'private'},accessor,proxy,
    {...data,[Symbol()]:true},Object.create(data),{...data,id:undefined},{...data,id:'A'.repeat(32)},
    {...data,id:'abc'},{...data,id:{toString(){calls++;return data.id;}}}]) refused(()=>reserve(root,value));
  for (const amount of [1.5,0,-1,NaN,Infinity,'123',1n,second.expectedSats+1])
    refused(()=>reserve(root,{...data,expectedSats:amount}));
  for (const address of [null,'',data.address+'\n','../lab',data.address.slice(1),'qbcrt1z'+'b'.repeat(58),
    'qbcrt1z'+'q'.repeat(57)+'/',{toString(){calls++;return data.address;}}]) {
    refused(()=>reserve(root,{...data,address}));
    refused(()=>lookup(root,address));
  }
  assert.equal(calls,0);
  assert.deepEqual(fs.readdirSync(root),[]);
});

test('reservations refuse missing roots, noncanonical paths, insecure directories and symlink aliases',t=>{
  const {home,root,book}=fixture(t);
  const alias=join(home,'alias');
  fs.symlinkSync(root,alias);
  const outer=join(home,'other');
  fs.symlinkSync(home,outer);
  for (const bad of ['',{},null,'/','relative','./lab',root+'/',root+'/../lab',join(home,'missing'),alias,join(outer,'lab')]) {
    refused(()=>validateRoot(bad));
    refused(()=>lookup(bad,data.address));
    refused(()=>reserve(bad,data));
  }
  for (const [directory,mode] of [[root,0o755],[root,0o770],[home,0o777]]) {
    fs.chmodSync(directory,mode);
    refused(()=>validateRoot(root));
    refused(()=>lookup(root,data.address));
    refused(()=>reserve(root,data));
    fs.chmodSync(directory,0o700);
  }
  fs.symlinkSync(home,book);
  refused(()=>lookup(root,data.address));
  refused(()=>reserve(root,data));
  fs.unlinkSync(book);
  fs.mkdirSync(book,{mode:0o755});
  fs.chmodSync(book,0o755);
  refused(()=>lookup(root,data.address));
  refused(()=>reserve(root,data));
});

test('reservations reject links, public files and directories in place of records',t=>{
  const {root,path}=fixture(t);
  reserve(root,data);
  fs.chmodSync(path,0o640);
  refused(()=>lookup(root,data.address));
  fs.chmodSync(path,0o600);
  fs.linkSync(path,path+'.linked');
  refused(()=>lookup(root,data.address));
  refused(()=>listReservations(root));
  refused(()=>reserve(root,data));
  fs.unlinkSync(path+'.linked');
  fs.renameSync(path,path+'.orig');
  for(const target of [path+'.orig',path+'.absent']) {
    fs.symlinkSync(target,path);
    refused(()=>lookup(root,data.address));
    refused(()=>reserve(root,data));
    fs.unlinkSync(path);
  }
  fs.mkdirSync(path,{mode:0o700});
  refused(()=>lookup(root,data.address));
  refused(()=>reserve(root,data));
  assert.equal(fs.existsSync(path+'.absent'),false);
});

test('corrupt, incomplete or misplaced reservations remain occupied without disclosing their contents',t=>{
  const {root,book,path}=fixture(t);
  reserve(root,data);
  reserve(root,second);
  const original=fs.readFileSync(path,'utf8');
  for (const contents of ['',original.slice(0,-1),'{"unexpected":"sensitive"}',original+'\n',Buffer.alloc(2048),
    original.replace(data.id,second.id),original.replace('"expectedSats":1','"expectedSats":2'),
    original.replace('"version":1','"version":1,"version":1'),fs.readFileSync(join(book,second.address+'.json'))]) {
    fs.writeFileSync(path,contents);
    refused(()=>lookup(root,data.address));
    refused(()=>listReservations(root));
    refused(()=>reserve(root,data));
    assert.deepEqual(fs.readFileSync(path),Buffer.from(contents));
  }
});

test('reservations flush both directories and the record and survive an interrupted write without reuse',t=>{
  const {root,path}=fixture(t);
  const sync=fs.fsyncSync,operations=[];
  const hook=t.mock.method(fs,'fsyncSync',fd=>{
    const stat=fs.fstatSync(fd);
    operations.push(stat.isDirectory()?'directory':'file');
    sync(fd);
  });
  reserve(root,second);
  hook.mock.restore();
  assert.deepEqual(operations,['directory','file','directory']);
  const io=t.mock.method(fs,'writeFileSync',fd=>{
    fs.writeSync(fd,'{"version":');
    throw new Error('Private I/O error');
  });
  try { refused(()=>reserve(root,data)); }
  finally { io.mock.restore(); }
  assert.equal(fs.readFileSync(path,'utf8'),'{"version":');
  refused(()=>lookup(root,data.address));
  refused(()=>reserve(root,data));
  assert.deepEqual(lookup(root,second.address),second);
});

test('a late directory sync error cannot claim success or release the address',t=>{
  const {root}=fixture(t);
  const sync=fs.fsyncSync;
  let flushed=false;
  const failure=t.mock.method(fs,'fsyncSync',fd=>{
    if (flushed && fs.fstatSync(fd).isDirectory()) throw new Error('Private sync error');
    sync(fd);
    if (fs.fstatSync(fd).isFile()) flushed=true;
  });
  try { refused(()=>reserve(root,data)); }
  finally { failure.mock.restore(); }
  assert.ok(flushed);
  assert.deepEqual(lookup(root,data.address),data);
  refused(()=>reserve(root,{...data,id:second.id}));
});

test('concurrent independent request writers claim an address exactly once',{timeout:20000},async t=>{
  const {root,book}=fixture(t);
  const module=new URL('../wallet/reservations.mjs',import.meta.url);
  const code=`
    import {reserve} from ${JSON.stringify(module.href)};
    const [root,record]=process.argv.slice(1);
    process.stdin.once('data',()=>{
      try { reserve(root,JSON.parse(record)); }
      catch { process.exitCode=2; }
    });
    process.stdout.write('ready');
  `;
  const jobs=Array.from({length:6},(_,i)=>{
    const request={...data,expectedSats:i+1,id:i.toString(16).repeat(32)};
    const child=spawn(process.execPath,['--input-type=module','-e',code,root,JSON.stringify(request)],{stdio:['pipe','pipe','ignore']});
    t.after(()=>{if(child.exitCode===null) child.kill();});
    const done=once(child,'exit').then(([status,signal])=>{
      assert.equal(signal,null);
      assert.ok(status===0 || status===2);
      return status===0?request:null;
    });
    const ready=Promise.race([once(child.stdout,'data'),done.then(()=>{
      throw new Error('Reservation writer exited before reaching the start barrier');
    })]);
    return {child,ready,done};
  });
  await Promise.all(jobs.map(j=>j.ready));
  for (const {child} of jobs) child.stdin.end('go');
  const wins=(await Promise.all(jobs.map(j=>j.done))).filter(Boolean);
  assert.deepEqual(wins,[lookup(root,data.address)]);
  assert.deepEqual(fs.readdirSync(book),[data.address+'.json']);
});
