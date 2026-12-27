// A reservation is permanent even if the wallet is later restored to an earlier
// key cursor. Only public request fields are stored. The checksum detects damage,
// not edits by someone who controls this account. Linux with procfs is required.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {types} from 'node:util';

const {O_RDONLY,O_WRONLY,O_CREAT,O_EXCL,O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
const directory=O_RDONLY|O_DIRECTORY|O_NOFOLLOW;
const maxBytes=384;
const addressOK=x=>typeof x==='string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(x);
function check(ok) {
  if (!ok) throw new Error('Invalid reservation');
}

// Never show paths, raw records or filesystem diagnostics to the caller.
function guarded(operation) {
  try { return operation(); }
  catch { throw new Error('Cannot verify or reserve this receiving address'); }
}

function record(value) {
  check(value && typeof value==='object' && !types.isProxy(value) &&
    Object.getPrototypeOf(value)===Object.prototype && Reflect.ownKeys(value).length===3);
  const field=key=>Object.getOwnPropertyDescriptor(value,key)?.value;
  const address=field('address'),expectedSats=field('expectedSats'),id=field('id');
  check(addressOK(address) && Number.isSafeInteger(expectedSats) && expectedSats>0 &&
    expectedSats<=21_000_000*100_000_000 && typeof id==='string' && /^[0-9a-f]{32}$/.test(id));
  return {address,expectedSats,id};
}

function encode(request) {
  const data={version:1,request};
  const sha256=createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return Buffer.from(JSON.stringify({...data,sha256})+'\n');
}

function privateDirectory(stat) {
  check(stat.isDirectory() && stat.uid===process.geteuid() && (stat.mode&0o7777)===0o700);
}

function rootInfo(root) {
  check(typeof root==='string' && root!=='/' && resolve(root)===root && !/[\x00-\x1f\x7f]/.test(root));
  const parents=[];
  for (let p=dirname(root);p!=='/';p=dirname(p)) parents.push(p);
  for (const p of parents.reverse()) {
    const s=fs.lstatSync(p);
    // In a user namespace the system-owned sticky /tmp and / may both
    // report an unmapped owner. Never extend that exception to its children.
    const sticky=Boolean(s.mode&0o1000);
    check(s.isDirectory() && (!(s.mode&0o022) || sticky) &&
      (s.uid===0 || s.uid===process.geteuid() || (p==='/tmp' && sticky && s.uid===fs.lstatSync('/').uid)));
  }
  const s=fs.lstatSync(root);
  privateDirectory(s);
  return s;
}

function pinned(fd,stat) {
  const path='/proc/self/fd/'+fd;
  const actual=fs.statSync(path);
  check(stat.dev===actual.dev && stat.ino===actual.ino);
  return path;
}

function atRoot(root,operation) {
  const before=rootInfo(root);
  const fd=fs.openSync(root,directory);
  try {
    const after=fs.fstatSync(fd);
    privateDirectory(after);
    check(before.dev===after.dev && before.ino===after.ino);
    return operation(fd,pinned(fd,after));
  } finally { fs.closeSync(fd); }
}

export function validateRoot(root) {
  guarded(()=>atRoot(root,()=>{}));
}

// Work relative to pinned directory descriptors so a path substitution cannot
// redirect the file operation. Only a missing book or record counts as absent.
function inBook(root,create,operation) {
  return atRoot(root,(parent,path)=>{
    const book=join(path,'qbit-requests');
    if (create) {
      try { fs.mkdirSync(book,{mode:0o700}); }
      catch (err) { if (err.code!=='EEXIST') throw err; }
      fs.fsyncSync(parent);
    }
    let fd;
    try { fd=fs.openSync(book,directory); }
    catch (err) {
      if (!create && err.code==='ENOENT') return null;
      throw err;
    }
    try {
      const stat=fs.fstatSync(fd);
      privateDirectory(stat);
      return operation(pinned(fd,stat),fd);
    } finally { fs.closeSync(fd); }
  });
}

function fileSize(fd) {
  const s=fs.fstatSync(fd);
  check(s.isFile() && s.uid===process.geteuid() && (s.mode&0o7777)===0o600 && s.nlink===1 && s.size<=maxBytes);
  return s.size;
}

export function reserve(root,value) {
  return guarded(()=>{
    const request=record(value),bytes=encode(request);
    return inBook(root,true,(path,book)=>{
      // Exclusive creation is the claim. Never remove or repair the file,
      // even if an interruption leaves a short or empty record.
      const fd=fs.openSync(join(path,request.address+'.json'),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
      try {
        check(fileSize(fd)===0);
        fs.writeFileSync(fd,bytes);
        check(fileSize(fd)===bytes.length);
        fs.fsyncSync(fd);
      } finally {
        try { fs.closeSync(fd); }
        finally { fs.fsyncSync(book); }
      }
      return request;
    });
  });
}

function readRecord(path,address) {
  let fd;
  try { fd=fs.openSync(join(path,address+'.json'),O_RDONLY|O_NOFOLLOW|O_NONBLOCK); }
  catch (err) {
    if (err.code==='ENOENT') return null;
    throw err;
  }
  try {
    const size=fileSize(fd);
    check(size>0);
    const bytes=Buffer.alloc(size+1);
    check(fs.readSync(fd,bytes)===size && fileSize(fd)===size);
    const data=bytes.subarray(0,size);
    const request=record(JSON.parse(data.toString('utf8')).request);
    check(request.address===address && data.equals(encode(request)));
    return request;
  } finally { fs.closeSync(fd); }
}

export function lookup(root,address) {
  return guarded(()=>{
    check(addressOK(address));
    return inBook(root,false,path=>readRecord(path,address));
  });
}

// A missing, unknown or unreadable entry invalidates the whole inventory.
// Enumerate with a fixed buffer to bound allocations even for a damaged book.
export function listReservations(root) {
  return guarded(()=>inBook(root,false,path=>{
    const entries=fs.opendirSync(path);
    const addresses=new Set();
    try {
      for (let entry; (entry=entries.readSync());) {
        const address=entry.name.slice(0,-5);
        check(addresses.size<4096 && entry.name.endsWith('.json') && addressOK(address) && !addresses.has(address));
        addresses.add(address);
      }
    } finally { entries.closeSync(); }
    return [...addresses].sort().map(address=>{
      const request=readRecord(path,address);
      check(request!==null);
      return request;
    });
  })??[]);
}
