// Project a trusted Qbit Core wallet onto a small, read-only browser view.
// Amounts are native wallet inventory. Never infer them by summing receipts.
import { isDeepStrictEqual } from 'node:util';

const GENESIS='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hash=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const count=v=>Number.isSafeInteger(v) && v>=0;
const local=v=>typeof v==='string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(v) && Number(v.slice(10))<=65535;
const check=ok=>{if (!ok) throw new Error('Incomplete wallet observation');};

function sats(value) {
  const n=Math.round(value*1e8);
  check(count(n) && n<=21000000*1e8 && n/1e8===value);
  return n;
}

async function anchor(rpc) {
  const info=await rpc('getblockchaininfo');
  check(info?.chain==='regtest' && count(info.blocks) && hash(info.bestblockhash));
  const pool=await rpc('getrawmempool',false,true);
  check(count(pool?.mempool_sequence) && Array.isArray(pool.txids) && pool.txids.length<=1000 &&
    pool.txids.every(hash) && new Set(pool.txids).size===pool.txids.length);
  return {height:info.blocks,tip:info.bestblockhash,sequence:pool.mempool_sequence,ids:[...pool.txids].sort()};
}

async function inventory(wallet,{height,tip}) {
  const info=await wallet('getwalletinfo');
  const funds=await wallet('getqbitbalance');
  check(info?.scanning===false && info.private_keys_enabled===true && info.descriptors===true &&
    info.lastprocessedblock?.height===height && info.lastprocessedblock.hash===tip &&
    count(info.unlocked_until) && typeof funds?.wallet_locked==='boolean' &&
    funds.wallet_locked===(info.unlocked_until===0));
  const balances={spendableSats:sats(funds.spendable),pendingSats:sats(funds.unconfirmed),
    lockedSats:sats(funds.locked),immatureSats:sats(funds.immature)};
  check(Object.values(balances).reduce((a,b)=>a+b,0)<=21000000*1e8);
  return {...balances,walletLocked:funds.wallet_locked};
}

async function recent(rpc,wallet,{height,ids}) {
  // Core returns the most recent activity oldest first. One transaction may
  // credit several outputs, so the identity of a receipt includes its vout.
  const rows=await wallet('listtransactions','*',101,0,true);
  check(Array.isArray(rows) && rows.length<=101);
  const seen=new Set(),active=new Map(),receipts=[];
  for (const row of [...rows].reverse()) {
    check(typeof row?.category==='string');
    if (row.category!=='receive' || !row.address?.startsWith('qbcrt1z')) continue;
    check(/^qbcrt1z[ac-hj-np-z02-9]{58}$/.test(row.address) && hash(row.txid) &&
      count(row.vout) && row.vout<=0xffffffff && count(row.time) && row.time<=0xffffffff &&
      Number.isSafeInteger(row.confirmations));
    const {txid,vout,address,confirmations,time}=row;
    // An unconfirmed wallet record can outlive a pool eviction or node restart.
    if (confirmations<0 || row.abandoned===true || (!confirmations && !ids.includes(txid))) continue;
    const outpoint=txid+':'+vout;
    check(!seen.has(outpoint));
    seen.add(outpoint);
    const blockHeight=confirmations?row.blockheight:null;
    if (confirmations) {
      check(count(blockHeight) && blockHeight>0 && height-blockHeight+1===confirmations &&
        hash(row.blockhash) && !ids.includes(txid));
      if (!active.has(blockHeight)) active.set(blockHeight,await rpc('getblockhash',blockHeight));
      check(active.get(blockHeight)===row.blockhash);
    } else check(row.blockhash==null && row.blockheight==null);
    receipts.push({txid,vout,address,amountSats:sats(row.amount),confirmations,blockHeight,time,
      status:confirmations?'confirmed':'pending'});
    if (receipts.length===50) break;
  }
  return receipts;
}

export async function readWallet(rpc,wallet) {
  try {
    const before=await anchor(rpc);
    const network=await rpc('getnetworkinfo');
    const peers=await rpc('getpeerinfo');
    check(network?.version===320100 && Array.isArray(peers) && network.connections===peers.length &&
      peers.every(p=>local(p.addr) && local(p.addrbind)) && await rpc('getblockhash',0)===GENESIS &&
      (await rpc('getmempoolinfo')).loaded===true);
    const balances=await inventory(wallet,before);
    const receipts=await recent(rpc,wallet,before);
    check(isDeepStrictEqual(balances,await inventory(wallet,before)) &&
          isDeepStrictEqual(before,await anchor(rpc)));
    return {height:before.height,tip:before.tip,peers:peers.length,updatedAt:Date.now(),stale:false,
      ...balances,receipts};
  } catch {
    throw new Error('Cannot read a consistent private wallet snapshot');
  }
}
