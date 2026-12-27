// Only disposable backups generated in this test are modified.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { start } from './test-core.mjs';

const record = Buffer.from('qbit_pool_v1');
const dbKey = Buffer.concat([Buffer.from([record.length]),record]);
let stage = 'startup';

function checkOrDamage(file,mode) {
  const db = new DatabaseSync(file);
  try {
    const row = db.prepare('SELECT value FROM main WHERE key=?').get(dbKey);
    if (!row) throw new Error('Missing encrypted key record');
    const data = Buffer.from(row.value);
    // Cursor, CompactSize count, then 32-byte commitment plus 48 encrypted bytes per slot.
    assert.equal(data.readUInt32LE(),17);
    assert.equal(data[4],32);
    assert.equal(data.length,5+32*(32+1+48));
    for (let i=0; i<32; i++) assert.equal(data[5+i*81+32],48);
    if (mode === 'missing') db.prepare('DELETE FROM main WHERE key=?').run(dbKey);
    if (mode === 'corrupt') {
      data[data.length-1] ^= 1;
      db.prepare('UPDATE main SET value=? WHERE key=?').run(data,dbKey);
    }
  } finally {
    db.close();
  }
}

async function check(binary) {
  const dir = mkdtempSync(join(tmpdir(),'qbit-storage-'));
  let node;
  try {
    node = await start(binary,dir);
    const {rpc} = node;
    const secret = randomBytes(32).toString('hex');
    stage = 'reject plaintext wallet';
    await rpc('createwallet','plain',false,true);
    await assert.rejects(rpc.wallet('plain')('getnewqbitaddress'),e => e.code === -4);
    stage = 'refill';
    await rpc('createwallet','keys',false,true,secret);
    const keys = rpc.wallet('keys');
    await keys('walletpassphrase',secret,90);
    const distinct = new Set();
    for (let i=1; i<=17; i++) {
      distinct.add(await keys('getnewqbitaddress'));
      assert.equal((await keys('getqbitbalance')).reserve,(16 - (i % 16)) % 16);
    }
    assert.equal(distinct.size,17);
    await keys('walletlock');
    const original = join(dir,'original.dat');
    await keys('backupwallet',original);
    await rpc('unloadwallet','keys');
    checkOrDamage(original,'intact');
    stage = 'missing key pool';
    const missing = join(dir,'missing.dat');
    copyFileSync(original,missing);
    checkOrDamage(missing,'missing');
    await assert.rejects(rpc('restorewallet','missing-copy',missing),e => e.code === -4);
    assert.ok(!(await rpc('listwallets')).includes('missing-copy'));
    stage = 'damaged encrypted reserve entry';
    const corrupt = join(dir,'damaged.dat');
    copyFileSync(original,corrupt);
    checkOrDamage(corrupt,'corrupt');
    await rpc('restorewallet','damaged-copy',corrupt);
    const damaged = rpc.wallet('damaged-copy');
    await assert.rejects(damaged('walletpassphrase',secret,30),e => e.code === -14);
    assert.equal((await damaged('getwalletinfo')).unlocked_until,0);
    await assert.rejects(damaged('getnewqbitaddress'),e => e.code === -13);
    stage = 'undamaged backup';
    await rpc('restorewallet','intact-copy',original);
    const restored = rpc.wallet('intact-copy');
    await restored('walletpassphrase',secret,30);
    distinct.add(await restored('getnewqbitaddress'));
    assert.equal(distinct.size,18);
    await restored('walletlock');
    assert.equal((await restored('getqbitbalance')).reserve,14);
    assert.equal(await node.shutdown(),0);
    node = null;
    console.log(JSON.stringify({
      plaintextWalletRejected:true,reserveBatch:16,issuedBeforeBackup:17,
      storedEncryptedSlots:32,missingPoolRefused:true,damagedReserveBlockedUnlock:true,
      intactBackupUnlocked:true,uniqueAddresses:18,
    },null,2));
  } finally {
    try { if (node) await node.shutdown(); } finally { rmSync(dir,{recursive:true,force:true}); }
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node core/check-wallet-storage.mjs /path/to/qbitd-lab');
  try { await check(resolve(process.argv[2])); }
  catch (error) {
    const line = error.stack?.match(/check-wallet-storage\.mjs:(\d+):\d+/)?.[1];
    console.error('Storage check failed during '+stage+' at line '+line+(Number.isInteger(error.code) ? ' RPC '+error.code : ''));
    process.exitCode = 1;
  }
}
