// Publish a closed Core backup without ever replacing a destination. Keeping
// the temporary directory next to the target makes the hard link local.
import {closeSync,constants,fstatSync,fsyncSync,linkSync,lstatSync,mkdtempSync,
  openSync,rmdirSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';

function check(ok) {
  if (!ok) throw new Error('Choose a fresh backup path in a trusted local directory');
}

export function checkDestination(path) {
  check(typeof path==='string' && path===resolve(path) && !/[\x00-\x1f\x7f]/.test(path));
  const parent=dirname(path);
  for (let p=parent;p!=='/';p=dirname(p)) {
    const s=lstatSync(p);
    const stickyTmp=p==='/tmp' && (s.mode&0o1000) && s.uid===lstatSync('/').uid;
    check(s.isDirectory() && (stickyTmp || ((s.uid===0 || s.uid===process.geteuid()) && !(s.mode&0o022))));
  }
  check(parent!=='/' && lstatSync(parent).uid===process.geteuid() &&
    !(lstatSync(parent).mode&0o022) && !lstatSync(path,{throwIfNoEntry:false}));
}

export async function saveBackup(wallet,path) {
  checkDestination(path);
  const parent=dirname(path);
  const dir=mkdtempSync(join(parent,'.qbit-backup-'));
  const pending=join(dir,'wallet.dat');
  try {
    await wallet('backupwallet',pending);
    const fd=openSync(pending,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const s=fstatSync(fd);
      check(s.isFile() && s.size>0 && s.nlink===1 && s.uid===process.geteuid() && !(s.mode&0o077));
      fsyncSync(fd);
      linkSync(pending,path);
      const out=lstatSync(path);
      check(out.dev===s.dev && out.ino===s.ino);
    } finally { closeSync(fd); }
  } finally {
    if (lstatSync(pending,{throwIfNoEntry:false})) unlinkSync(pending);
    rmdirSync(dir);
  }
  const fd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
