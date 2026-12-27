// A self-contained snapshot of one encrypted wallet and every reservation
// in its data directory. Keep the returned digest outside the backup set.
// The manifest and reservation book contain public payment metadata.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {basename,dirname,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {listReservations,reserve,validateRoot} from './reservations.mjs';
import {checkDestination,saveBackup} from './request-backup.mjs';
import {readRequests} from './requests.mjs';

const {O_RDONLY,O_WRONLY,O_DIRECTORY,O_EXCL,O_CREAT,O_NOFOLLOW,O_NONBLOCK}=fs.constants;
const walletLimit=64*1024*1024,manifestLimit=1024*1024;
const book='qbit-requests',database='wallet.dat',seal='manifest.json';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const failure=()=>new Error('Cannot create, verify or copy this wallet backup set');
function check(ok) { if (!ok) throw failure(); }
function disjoint(a,b) {
  check(a!==b && !a.startsWith(b+'/') && !b.startsWith(a+'/'));
}

function same(a,b) {
  check(a.ino===b.ino && a.dev===b.dev);
}

// Keep the directory open across wallet RPCs. Verify its pathname again
// whenever an operation needs to use an absolute path outside this module.
function pin(path) {
  validateRoot(path);
  const fd=fs.openSync(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
  try {
    const reference='/proc/self/fd/'+fd;
    const stat=fs.fstatSync(fd);
    const verify=()=>{
      validateRoot(path);
      same(stat,fs.lstatSync(path));
      same(stat,fs.statSync(reference));
    };
    verify();
    return {path,reference,verify,flush:()=>fs.fsyncSync(fd),close:()=>fs.closeSync(fd)};
  } catch (error) { fs.closeSync(fd); throw error; }
}

function layout(dir,names) {
  dir.verify();
  const expected=new Set(names);
  const entries=fs.opendirSync(dir.reference);
  try {
    for (let entry; (entry=entries.readSync());) check(expected.delete(entry.name));
    check(expected.size===0);
  } finally { entries.closeSync(); }
}

function regular(stat,limit) {
  check(stat.isFile() && stat.nlink===1 && stat.uid===process.geteuid() &&
    (stat.mode&0o7777)===0o600 && stat.size>0 && stat.size<=limit);
}

function bytes(dir,name,limit) {
  const path=join(dir.reference,name);
  const initial=fs.lstatSync(path);
  regular(initial,limit);
  const fd=fs.openSync(path,O_RDONLY|O_NONBLOCK|O_NOFOLLOW);
  try {
    const before=fs.fstatSync(fd);
    same(initial,before);
    regular(before,limit);
    const data=Buffer.alloc(before.size);
    for (let used=0;used<data.length;) {
      const n=fs.readSync(fd,data,used,data.length-used,null);
      check(n>0);
      used+=n;
    }
    const after=fs.lstatSync(path);
    regular(after,limit);
    same(before,after);
    check(after.size===before.size && after.ctimeMs===before.ctimeMs);
    return data;
  } finally { fs.closeSync(fd); }
}

// No retries over a partial file. An interrupted directory stays occupied.
function writeNew(dir,name,data) {
  dir.verify();
  const fd=fs.openSync(join(dir.reference,name),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
  try {
    fs.writeFileSync(fd,data);
    regular(fs.fstatSync(fd),data.length);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  dir.flush();
}

function manifest(walletBytes,reservations,requests) {
  const data={
    version:1,walletBytes:walletBytes.length,walletSha256:digest(walletBytes),
    reservations,addresses:requests.map(r=>r.address)
  };
  return Buffer.from(JSON.stringify(data)+'\n');
}

// Rebuild the canonical manifest from the actual wallet and book. A staged
// directory has no manifest of its own, so use the already pinned bytes.
function inspect(dir,fingerprint,staged) {
  check(typeof fingerprint==='string' && /^[a-f0-9]{64}$/.test(fingerprint));
  const names=staged?[database,book]:[database,book,seal];
  layout(dir,names);
  const encoded=staged??bytes(dir,seal,manifestLimit);
  check(encoded.length<=manifestLimit && digest(encoded)===fingerprint);
  const {addresses}=JSON.parse(encoded.toString('utf8'));
  check(Array.isArray(addresses) && addresses.length>0 && addresses.length<=4096);
  const wanted=new Set(addresses);
  const reservations=listReservations(dir.path);
  const requests=reservations.filter(r=>wanted.has(r.address));
  check(requests.length===addresses.length && new Set(requests.map(r=>r.id)).size===requests.length);
  const walletBytes=bytes(dir,database,walletLimit);
  check(encoded.equals(manifest(walletBytes,reservations,requests)));
  layout(dir,names);
  return {result:{fingerprint,requests,reservations},encoded,walletBytes};
}

function copyBook(dir,reservations) {
  // Claim the whole book first, including when another copy races this one.
  fs.mkdirSync(join(dir.reference,book),{mode:0o700});
  dir.flush();
  for (const record of reservations) reserve(dir.path,record);
  dir.verify();
  check(isDeepStrictEqual(listReservations(dir.path),reservations));
}

export async function createSet(wallet,root,destination) {
  try {
    checkDestination(destination);
    disjoint(join(root,book),destination);
    const source=pin(root);
    try {
      const parent=pin(dirname(destination));
      try {
        const reservations=listReservations(root);
        const requests=await readRequests(wallet,root);
        check(requests.length>0);
        source.verify();
        parent.verify();
        fs.mkdirSync(join(parent.reference,basename(destination)),{mode:0o700});
        parent.flush();
        const dir=pin(destination);
        try {
          copyBook(dir,reservations);
          await saveBackup(wallet,join(destination,database));
          dir.verify();
          const encoded=manifest(bytes(dir,database,walletLimit),reservations,requests);
          const fingerprint=digest(encoded);
          check(isDeepStrictEqual(requests,await readRequests(wallet,root)));
          source.verify();
          check(isDeepStrictEqual(reservations,listReservations(root)));
          inspect(dir,fingerprint,encoded);
          writeNew(dir,seal,encoded);
          return inspect(dir,fingerprint).result;
        } finally { dir.close(); }
      } finally { parent.close(); }
    } finally { source.close(); }
  } catch { throw failure(); }
}

function verified(directory,fingerprint) {
  const dir=pin(directory);
  try { return inspect(dir,fingerprint); }
  finally { dir.close(); }
}

export function verifySet(directory,fingerprint) {
  try { return verified(directory,fingerprint).result; }
  catch { throw failure(); }
}

export function copySet(directory,fingerprint,freshRoot) {
  try {
    disjoint(directory,freshRoot);
    const {result,encoded,walletBytes}=verified(directory,fingerprint);
    const target=pin(freshRoot);
    try {
      layout(target,[]);
      copyBook(target,result.reservations);
      writeNew(target,database,walletBytes);
      return inspect(target,fingerprint,encoded).result;
    } finally { target.close(); }
  } catch { throw failure(); }
}
