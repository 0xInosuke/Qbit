// Core persists the amount and random identifier in its receiving label.
// The independent book remembers reservations across wallet cursor rollback.
import {randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {listReservations,lookup,reserve,validateRoot} from './reservations.mjs';

const prefix='qbit-request:';
const native=address=>typeof address==='string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address);
const valid=n=>Number.isSafeInteger(n) && n>0 && n<=21_000_000*100_000_000;
const label=r=>prefix+'v1:'+r.id+':'+r.expectedSats;
function check(ok) {
  if (!ok) throw new Error('Cannot verify the saved receiving request');
}

export function reservedLabel(value) {
  return typeof value==='string' && value.startsWith(prefix);
}

export function requestAmount(amount) {
  const m=typeof amount==='string' && /^(0|[1-9][0-9]{0,7})(?:\.([0-9]{1,8}))?$/.exec(amount);
  check(m);
  const sats=Number(m[1])*100_000_000+Number((m[2]??'').padEnd(8,'0'));
  check(valid(sats));
  return sats;
}

function owned(info,r) {
  check(info?.address===r.address && info.ismine===true && info.ischange===false &&
    info.iswatchonly===false && info.iswitness===true && info.witness_version===2 &&
    typeof info.witness_program==='string' && /^[a-f0-9]{64}$/.test(info.witness_program) &&
    info.scriptPubKey==='5220'+info.witness_program &&
    isDeepStrictEqual(info.labels,[label(r)]));
}

async function state(wallet,locked) {
  const info=await wallet('getwalletinfo');
  check(info?.private_keys_enabled===true && info.descriptors===true && info.blank===true &&
    info.scanning===false && Number.isSafeInteger(info.unlocked_until) &&
    (locked?info.unlocked_until===0:info.unlocked_until>0));
  check(typeof info.walletname==='string' && info.walletname.length>0);
  return info.walletname;
}

// Include unused destinations. A shortened activity window would lose unpaid
// requests and could silently treat a change to a label as a new request.
async function collect(wallet,root,issuing=false) {
  const book=listReservations(root);
  if (issuing) check(book.length<4096);
  const saved=new Map(book.map(r=>[r.address,r]));
  const rows=await wallet('listreceivedbyaddress',0,true,true);
  check(Array.isArray(rows) && rows.length<=(issuing?4095:4096));
  const seen=new Set(), ids=new Set(), records=[];
  for (const row of rows) {
    check(typeof row?.address==='string' && typeof row.label==='string' && !seen.has(row.address));
    seen.add(row.address);
    const record=saved.get(row.address);
    if (!record && !reservedLabel(row.label)) continue;
    check(record && row.label===label(record) && !ids.has(record.id));
    ids.add(record.id);
    records.push(record);
  }
  // An older wallet can still own an unused reserved key with no label.
  // Detect it before the cursor can allocate it for receiving or change.
  for (const {address} of book) {
    if (seen.has(address)) continue;
    const info=await wallet('getaddressinfo',address);
    check(info?.address===address && info.ismine===false);
  }
  check(isDeepStrictEqual(book,listReservations(root)));
  return records.sort((a,b)=>a.address<b.address?-1:1);
}

export async function readRequests(wallet,root) {
  validateRoot(root);
  const name=await state(wallet,true);
  const records=await collect(wallet,root);
  for (const record of records) owned(await wallet('getaddressinfo',record.address),record);
  check(isDeepStrictEqual(records,await collect(wallet,root)) && name===await state(wallet,true));
  return records;
}

// Called by an explicitly unlocked writer. Never return an address unless
// it was freshly reserved and carries exactly the expected wallet label.
export async function newRequest(wallet,root,expectedSats) {
  check(valid(expectedSats));
  validateRoot(root);
  await state(wallet,false);
  const previous=await collect(wallet,root,true);
  const id=randomBytes(16).toString('hex');
  check(!previous.some(r=>r.id===id));
  const address=await wallet('getnewqbitaddress',label({id,expectedSats}));
  check(native(address));
  const record={address,expectedSats,id};
  owned(await wallet('getaddressinfo',address),record);
  const history=await wallet('listreceivedbyaddress',0,true,true,address);
  check(Array.isArray(history) && history.length===1 && history[0].address===address &&
    history[0].label===label(record) && history[0].amount===0 && history[0].confirmations===0 &&
    isDeepStrictEqual(history[0].txids,[]));
  return reserve(root,record);
}

// The browser's channel retains its fixed RPC allowlist. Pin the local record
// here and compare it at both ownership checks on every refresh.
export function pinRequest(wallet,root,{address,expectedSats}) {
  const saved=lookup(root,address);
  if (expectedSats===undefined) check(saved);
  else check(valid(expectedSats) && (!saved || saved.expectedSats===expectedSats));
  const receive={address,expectedSats:saved?.expectedSats??expectedSats};
  async function guarded(method,...params) {
    const reply=await wallet(method,...params);
    if (method==='getaddressinfo') {
      check(params.length===1 && params[0]===address && isDeepStrictEqual(saved,lookup(root,address)));
      if (saved) owned(reply,saved);
      else check(Array.isArray(reply?.labels) && !reply.labels.some(reservedLabel));
    }
    return reply;
  }
  return {wallet:guarded,receive};
}
