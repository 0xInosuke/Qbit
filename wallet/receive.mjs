// A payment request is pinned by the terminal operator. The page never
// supplies an address or transaction ID to the wallet. Core owns decoding.
import {isDeepStrictEqual} from 'node:util';
import {readWallet} from './snapshot.mjs';

const MAX_MONEY=21000000*100000000;
const hash=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
const natural=x=>Number.isSafeInteger(x) && x>=0;
function check(ok) {
  if (!ok) throw new Error('Cannot verify this receiving request');
}

export function parseRequest(address,amount) {
  check(typeof address==='string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address));
  check(typeof amount==='string' && /^(0|[1-9][0-9]{0,7})(?:\.[0-9]{1,8})?$/.test(amount));
  const [whole,fraction='']=amount.split('.');
  const expectedSats=Number(whole)*100000000+Number(fraction.padEnd(8,'0'));
  check(expectedSats>0 && expectedSats<=MAX_MONEY);
  return {address,expectedSats};
}

function sats(x) {
  const value=Math.round(x*100000000);
  check(natural(value) && value<=MAX_MONEY && value/100000000===x);
  return value;
}

async function owner(wallet,address) {
  const info=await wallet('getaddressinfo',address);
  // Issued receiving entries have a label (possibly empty). Reserve and
  // change entries must never be promoted into customer-facing requests.
  check(info?.address===address && info.ismine===true && info.ischange===false &&
    info.iswatchonly===false && info.iswitness===true && info.witness_version===2 &&
    hash(info.witness_program) && info.scriptPubKey==='5220'+info.witness_program &&
    Array.isArray(info.labels) && info.labels.length>0 && info.labels.every(x=>typeof x==='string'));
  return info.scriptPubKey;
}

async function pool(rpc) {
  const {txids,mempool_sequence}=await rpc('getrawmempool',false,true);
  check(natural(mempool_sequence) && Array.isArray(txids) && txids.length<=1000 &&
    txids.every(hash) && new Set(txids).size===txids.length);
  return {sequence:mempool_sequence,ids:[...txids].sort()};
}

async function summary(wallet,address) {
  const list=await wallet('listreceivedbyaddress',0,true,true,address);
  check(Array.isArray(list) && list.length===1 && list[0]?.address===address);
  const {amount,txids,confirmations}=list[0];
  check(Array.isArray(txids) && txids.length<=32 && txids.every(hash) && natural(confirmations));
  return {total:sats(amount),ids:[...new Set(txids)].sort(),confirmations};
}

async function scan(rpc,wallet,address,expectedSats) {
  check(typeof address==='string' && /^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(address));
  check(natural(expectedSats) && expectedSats>0 && expectedSats<=MAX_MONEY);
  const initial=await pool(rpc);
  const snapshot=await readWallet(rpc,wallet);
  const script=await owner(wallet,address);
  const before=await summary(wallet,address);
  const payments=[];
  let confirmedSats=0,pendingSats=0,total=0,minimum=Infinity,review=false,outputs=0;
  for (const txid of before.ids) {
    const tx=await wallet('gettransaction',txid,true,true);
    const {confirmations,time,decoded,details,lastprocessedblock}=tx;
    check(tx.txid===txid && decoded?.txid===txid && Array.isArray(decoded.vout) && Array.isArray(details) &&
      natural(time) && time<=0xffffffff && natural(confirmations) &&
      lastprocessedblock?.hash===snapshot.tip && lastprocessedblock.height===snapshot.height);
    minimum=Math.min(minimum,confirmations);
    const blockHeight=confirmations?tx.blockheight:null;
    if (confirmations) {
      check(natural(blockHeight) && blockHeight>0 && snapshot.height-blockHeight+1===confirmations &&
        !initial.ids.includes(txid) && hash(tx.blockhash) && await rpc('getblockhash',blockHeight)===tx.blockhash);
    } else check(tx.blockhash==null && tx.blockheight==null);
    // A wallet record can survive eviction. It must never be presented
    // as a pending payment until the transaction returns to the pool.
    const active=confirmations>0 || initial.ids.includes(txid);
    if (!active || details.some(row=>row.category==='send')) review=true;
    const incoming=details.filter(row=>row.category==='receive' && row.address===address);
    const matches=decoded.vout.filter(out=>out.scriptPubKey?.hex===script || out.scriptPubKey?.address===address);
    outputs+=matches.length;
    check(matches.length>0 && incoming.length===matches.length && outputs<=32);
    const indices=new Set();
    for (const row of incoming) {
      const vout=row.vout;
      check(natural(vout) && !indices.has(vout));
      indices.add(vout);
      const out=decoded.vout[vout];
      check(out?.n===vout && out.scriptPubKey?.hex===script && out.scriptPubKey.address===address &&
        out.value===row.amount && row.abandoned!==true);
      const amountSats=sats(out.value);
      total+=amountSats;
      check(natural(total) && total<=MAX_MONEY);
      if (!active) continue;
      if (confirmations) confirmedSats+=amountSats;
      else pendingSats+=amountSats;
      payments.push({txid,vout,amountSats,confirmations,blockHeight,time,status:confirmations?'confirmed':'pending'});
    }
  }
  check(total===before.total && before.confirmations===(before.ids.length?minimum:0));
  // The viewer only lists recent activity. A request inspects its own
  // address history and must agree with every visible matching outpoint.
  for (const row of snapshot.receipts.filter(r=>r.address===address)) {
    check(payments.some(p=>p.txid===row.txid && p.vout===row.vout &&
      p.amountSats===row.amountSats && p.confirmations===row.confirmations));
  }
  check(await owner(wallet,address)===script && isDeepStrictEqual(before,await summary(wallet,address)));
  // Freezing a coin can move funds between inventory buckets even when
  // neither the chain tip nor the pool sequence changes during the scan.
  const funds=await wallet('getqbitbalance');
  check(funds.wallet_locked===snapshot.walletLocked && sats(funds.locked)===snapshot.lockedSats &&
    sats(funds.immature)===snapshot.immatureSats && sats(funds.unconfirmed)===snapshot.pendingSats &&
    sats(funds.spendable)===snapshot.spendableSats);
  const after=await wallet('getwalletinfo');
  check(after.scanning===false && after.private_keys_enabled===true && after.descriptors===true &&
    after.lastprocessedblock?.hash===snapshot.tip && after.lastprocessedblock.height===snapshot.height &&
    natural(after.unlocked_until) && (after.unlocked_until===0)===snapshot.walletLocked);
  check(isDeepStrictEqual(initial,await pool(rpc)));
  const tip=await rpc('getblockchaininfo');
  check(tip.chain==='regtest' && tip.blocks===snapshot.height && tip.bestblockhash===snapshot.tip);
  const status=review || payments.length>1 || (payments.length===1 && total!==expectedSats)
    ? 'review' : payments[0]?.status??'waiting';
  return {...snapshot,receive:{address,expectedSats,status,confirmedSats,pendingSats,payments}};
}

export async function readReceive(rpc,wallet,address,expectedSats) {
  try { return await scan(rpc,wallet,address,expectedSats); }
  catch { throw new Error('Cannot verify this receiving request'); }
}
