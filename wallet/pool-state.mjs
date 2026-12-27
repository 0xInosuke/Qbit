// Read only public witness programs. The remaining count alone repeats every
// 16 allocations. Compare the full inventory as well as the effective cursor.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

const batch=16,limit=10_000;
const descriptor=/^raw\(5220([0-9a-f]{64})\)#[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8}$/;
function check(ok) {
  if (!ok) throw new Error('Cannot verify the locked wallet key pool');
}

async function locked(wallet,name) {
  const info=await wallet('getwalletinfo');
  check(info?.descriptors===true && info.private_keys_enabled===true && info.blank===true &&
    info.external_signer===false && info.scanning===false && info.unlocked_until===0 &&
    typeof info.walletname==='string' && info.walletname.length>0 &&
    (name===undefined || info.walletname===name));
  return info.walletname;
}

async function snapshot(wallet,name) {
  const inventory=await wallet('listdescriptors',false);
  const rows=inventory?.descriptors;
  check(inventory?.wallet_name===name && Array.isArray(rows) && rows.length>0 &&
    rows.length<=limit && rows.length%batch===0);
  const programs=new Set();
  for (const row of rows) {
    check(row?.active===false && Number.isSafeInteger(row.timestamp) && row.timestamp>=0 &&
      typeof row.desc==='string' && row.desc.length===82 && Object.keys(row).length===3);
    const match=descriptor.exec(row.desc);
    check(match && !programs.has(match[1]));
    programs.add(match[1]);
  }
  const balance=await wallet('getqbitbalance');
  const reserve=balance?.reserve;
  check(balance?.wallet_locked===true && Number.isSafeInteger(reserve) && reserve>=0 && reserve<batch);
  // Descriptor ordering and creation times do not affect address ownership.
  const digest=createHash('sha256').update([...programs].sort().join(''),'ascii').digest('hex');
  return {size:programs.size,reserve,digest};
}

export async function readPoolState(wallet,expectedName) {
  const name=await locked(wallet,expectedName);
  const state=await snapshot(wallet,name);
  check(isDeepStrictEqual(state,await snapshot(wallet,name)));
  await locked(wallet,name);
  return state;
}
