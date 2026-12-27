// Read-only, memory-bounded index for a trusted local Core 32.1 Qbit regtest.
// Core validates the ledger. Retain only the public fields needed by the UI.
const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const MAX_HEIGHT=4095, MAX_TX=20000, MAX_IO=100000, MAX_POOL=1000, PAGE=12;
const hex=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
const integer=x=>Number.isSafeInteger(x) && x>=0;
const local=x=>typeof x==='string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(x) && Number(x.slice(10))<=65535;
const address=x=>typeof x==='string' && /^(qbcrt1[ac-hj-np-z02-9]{6,84}|[mn2][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(x);
function check(ok) {
  if (!ok) throw new Error('Incomplete, inconsistent or unsupported private ledger');
}
function amount(value) {
  const sats=Math.round(value*1e8);
  check(integer(sats) && sats<=21000000*1e8 && sats/1e8===value);
  return sats;
}

function transaction(tx,coinbase) {
  check(hex(tx?.txid) && Array.isArray(tx.vin) && tx.vin.length && Array.isArray(tx.vout) && tx.vout.length);
  if (coinbase) check(tx.vin.length===1 && typeof tx.vin[0].coinbase==='string');
  const inputs=coinbase?[]:tx.vin.map(input=>{
    check(hex(input.txid) && integer(input.vout) && !Object.hasOwn(input,'coinbase'));
    return {txid:input.txid,vout:input.vout};
  });
  const outputs=tx.vout.map((o,vout)=>{
    const script=o.scriptPubKey;
    check(o.n===vout && script && typeof script==='object' && !Array.isArray(script) &&
      (script.address===undefined || address(script.address)));
    return {vout,address:script.address??null,sats:amount(o.value)};
  });
  const totalSats=outputs.reduce((sum,o)=>sum+o.sats,0);
  check(integer(totalSats) && totalSats<=21000000*1e8);
  return {txid:tx.txid,coinbase,inputs,outputs,totalSats};
}

function block(row,hash,height,previous,tipHeight) {
  check(row?.hash===hash && hex(hash) && row.height===height && row.confirmations===tipHeight-height+1 &&
    (row.previousblockhash??null)===previous && integer(row.time) && integer(row.size) &&
    integer(row.weight) && Array.isArray(row.tx) && row.tx.length===row.nTx && row.nTx>0);
  const txs=row.tx.map((tx,i)=>transaction(tx,i===0));
  return {data:{height,hash,previous,time:row.time,size:row.size,weight:row.weight,txCount:txs.length},
    txs,io:txs.reduce((n,t)=>n+t.inputs.length+t.outputs.length,0)};
}

// Native mempool order is arbitrary. Apply parents before children without
// recursing through untrusted data. All other inputs must exist on the chain.
function orderPool(txs) {
  const byId=new Map(txs.map(t=>[t.txid,t]));
  const ordered=[],done=new Set();
  while (done.size<txs.length) {
    const before=done.size;
    for (const tx of txs) {
      if (done.has(tx.txid) || tx.inputs.some(i=>byId.has(i.txid) && !done.has(i.txid))) continue;
      done.add(tx.txid);
      ordered.push(tx);
    }
    check(done.size>before);
  }
  return ordered;
}

function assemble(chain,pool) {
  const height=chain.length-1;
  const blocks=new Map(),transactions=new Map(),accounts=new Map(),coins=new Map();
  function touch(addr,tx) {
    if (!addr) return null;
    if (!accounts.has(addr)) accounts.set(addr,{item:{address:addr,balanceSats:0,spendableSats:0,
      immatureSats:0,pendingSats:0,receivedSats:0,sentSats:0,txCount:0},history:[]});
    const {item,history}=accounts.get(addr);
    if (history.at(-1)!==tx) {
      history.push(tx);
      item.txCount++;
    }
    return item;
  }
  function apply(t,b) {
    check(!transactions.has(t.txid));
    const tx={...t,inputs:[],height:b?.height??null,blockHash:b?.hash??null,time:b?.time??null,
      confirmations:b?.confirmations??0,feeSats:null};
    let valueIn=0;
    for (const i of t.inputs) {
      const key=i.txid+':'+i.vout;
      const prev=coins.get(key);
      // Check maturity at the actual spend height. A pending spend is
      // evaluated for the next block, never at a future tip.
      check(prev && (b?.height??height+1)>=prev.firstSpendHeight);
      coins.delete(key);
      const {sats,address}=prev;
      tx.inputs.push({...i,address,sats});
      valueIn+=sats;
      const a=touch(address,tx);
      if (!a) continue;
      if (b) {
        a.sentSats+=sats;
        a.balanceSats-=sats;
      } else a.pendingSats-=sats;
      if (prev.confirmed) a.spendableSats-=sats;
    }
    if (!t.coinbase) {
      check(integer(valueIn) && valueIn>=t.totalSats);
      tx.feeSats=valueIn-t.totalSats;
    }
    // The genesis transaction is visible but its outputs never enter the UTXO set.
    if (b?.height!==0) for (const o of t.outputs) {
      const immature=t.coinbase && tx.confirmations<100;
      coins.set(tx.txid+':'+o.vout,{...o,firstSpendHeight:t.coinbase?b.height+100:0,confirmed:Boolean(b)});
      const a=touch(o.address,tx);
      if (!a) continue;
      if (!b) a.pendingSats+=o.sats;
      else {
        a.balanceSats+=o.sats;
        a.receivedSats+=o.sats;
        if (immature) a.immatureSats+=o.sats;
        else a.spendableSats+=o.sats;
      }
    }
    transactions.set(tx.txid,tx);
    return tx;
  }
  for (const {data,txs} of chain) {
    const item={...data,confirmations:height-data.height+1};
    check(!blocks.has(item.hash));
    blocks.set(item.hash,{item,history:txs.map(t=>apply(t,item))});
  }
  for (const t of orderPool(pool)) apply(t,null);
  for (const {item} of accounts.values()) {
    check([item.balanceSats,item.spendableSats,item.immatureSats,item.receivedSats,item.sentSats,
      item.balanceSats+item.pendingSats].every(integer));
  }
  return {blocks,transactions,accounts,latest:[...transactions.values()].reverse(),
    recent:[...blocks.values()].reverse().map(b=>b.item)};
}

function list(rows,page,reverse=false) {
  const total=rows.length,pages=Math.max(1,Math.ceil(total/PAGE));
  page=integer(page) && page>0?Math.min(page,pages):1;
  const offset=(page-1)*PAGE;
  return {total,pages,page,rows:reverse?rows.slice(Math.max(total-offset-PAGE,0),total-offset).reverse():
    rows.slice(offset,offset+PAGE)};
}

export class NativeIndex {
  #rpc;
  #chain=[];
  #snapshot;
  #inflight;
  #poolKey;
  constructor(rpc) {
    check(typeof rpc==='function');
    this.#rpc=rpc;
  }

  refresh() {
    this.#inflight??=this.#refresh().catch(()=>{
      if (this.#snapshot) this.#snapshot.info.stale=true;
      throw new Error('Native explorer could not refresh its private snapshot');
    }).finally(()=>{ this.#inflight=undefined; });
    return this.#inflight;
  }

  async #refresh() {
    const rpc=this.#rpc;
    async function anchor() {
      const state=await rpc('getblockchaininfo');
      check(state?.chain==='regtest' && state.pruned===false && integer(state.blocks) &&
        state.blocks<=MAX_HEIGHT && hex(state.bestblockhash));
      return {height:state.blocks,tip:state.bestblockhash};
    }
    async function mempool() {
      const {txids,mempool_sequence:sequence}=await rpc('getrawmempool',false,true);
      check(integer(sequence) && Array.isArray(txids) && txids.length<=MAX_POOL &&
        txids.every(hex) && new Set(txids).size===txids.length);
      return {txids,key:sequence+':'+[...txids].sort().join(',')};
    }
    const {height,tip}=await anchor();
    const net=await rpc('getnetworkinfo');
    const help=await rpc('help','getnewqbitaddress');
    check(net.version===320100 && await rpc('getblockhash',0)===GENESIS &&
      typeof help==='string' && /^getnewqbitaddress\s/.test(help) &&
      (await rpc('getmempoolinfo')).loaded===true);
    const peers=await rpc('getpeerinfo');
    check(Array.isArray(peers) && peers.length===net.connections &&
      peers.every(p=>local(p.addr) && local(p.addrbind)));
    const pool=await mempool();
    let next=this.#snapshot, chain=this.#chain;
    if (next?.info.tip===tip) check(next.info.height===height);
    if (next?.info.tip!==tip || this.#poolKey!==pool.key) {
      // Find the last common active block. Discard the entire orphaned
      // suffix before rebuilding balances, then publish the new state once.
      let lo=-1,hi=Math.min(height+1,chain.length);
      while (lo+1<hi) {
        const mid=Math.floor((hi+lo)/2);
        if (chain[mid].data.hash===await rpc('getblockhash',mid)) lo=mid;
        else hi=mid;
      }
      chain=chain.slice(0,lo+1);
      let count=pool.txids.length, io=0;
      for (const b of chain) { count+=b.txs.length; io+=b.io; }
      check(count<=MAX_TX && io<=MAX_IO);
      for (let h=chain.length;h<=height;h++) {
        const hash=h===0?GENESIS:await rpc('getblockhash',h);
        check(hex(hash));
        const b=block(await rpc('getblock',hash,2),hash,h,chain.at(-1)?.data.hash??null,height);
        count+=b.txs.length;
        io+=b.io;
        check(count<=MAX_TX && io<=MAX_IO);
        chain.push(b);
      }
      check(chain.at(-1).data.hash===tip);
      const pending=[];
      for (const id of pool.txids) {
        const row=await rpc('getrawtransaction',id,true);
        check(row.txid===id && !row.blockhash && (row.confirmations??0)===0);
        const tx=transaction(row,false);
        io+=tx.inputs.length+tx.outputs.length;
        check(io<=MAX_IO);
        pending.push(tx);
      }
      next=assemble(chain,pending);
    }
    const after=await mempool();
    const last=await anchor();
    check(after.key===pool.key && height===last.height && tip===last.tip);
    const info={height,tip,peers:peers.length,pending:pool.txids.length,txCount:next.transactions.size,
      updatedAt:Date.now(),stale:false};
    this.#snapshot={...next,info};
    this.#chain=chain;
    this.#poolKey=pool.key;
    return {...info};
  }

  view({q,list:kind,page=1}={}) {
    check(this.#snapshot);
    const {info,blocks,transactions,accounts,recent,latest}=this.#snapshot;
    const reply=(type,data)=>structuredClone({info,type,...data});
    if (q!==undefined) {
      check(typeof q==='string' && q.length<=128);
      const term=q.trim();
      const key=term.toLowerCase();
      const block=/^(0|[1-9]\d{0,8})$/.test(term)?
        blocks.get(this.#chain[Number(term)]?.data.hash):blocks.get(key);
      const account=accounts.get(/^qbcrt1/i.test(term)?key:term);
      if (block || account) {
        const {item,history}=block??account;
        const {rows,...paging}=list(history,Number(page),!block);
        return reply(block?'block':'address',{item,transactions:rows,...paging});
      }
      if (transactions.has(key)) return reply('transaction',{item:transactions.get(key)});
      return reply('missing');
    }
    if (kind==='blocks' || kind==='transactions')
      return reply(kind,list(kind==='blocks'?recent:latest,Number(page)));
    return reply('overview',{blocks:recent.slice(0,6),transactions:latest.slice(0,6)});
  }
}
