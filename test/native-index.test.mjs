// Synthetic decoded RPC data. No daemon, wallet, clock or random keys required.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeIndex } from '../native/index.mjs';
import { observeSpend } from '../lab/spend-index.mjs';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const COIN = 100_000_000, REWARD = 50*COIN, CREDIT = 1_000_001, BRIDGE = CREDIT+300;
const CHANGE = REWARD-BRIDGE-500;
const hex = n=>n.toString(16).padStart(64,'0');
const marker = 'deadbeef'.repeat(24);
const [alice,bridge,bob,miner,genesis] = [...'acdef'].map(letter=>'qbcrt1z'+letter.repeat(58));
const peer = {addr:'127.0.0.1:18001',addrbind:'127.0.0.1:18002',subver:marker};

function tx(txid,inputs,outputs) {
  return {txid,hex:marker,vin:inputs ? inputs.map(([txid,vout])=>
    ({txid,vout,scriptSig:{hex:marker},txinwitness:[marker]})) : [{coinbase:marker}],
    vout:outputs.map(([address,sats],n)=>({n,value:sats/COIN,
      scriptPubKey:{address,asm:marker,hex:marker,desc:marker}}))};
}

function pair() {
  const parent = tx(hex(7001),[[hex(1),0]],[[bridge,BRIDGE],[alice,CHANGE]]);
  const child = tx(hex(7002),[[parent.txid,0]],[[bob,CREDIT-1],[bob,1]]);
  return {parent,child};
}

function fixture(height=100) {
  const blocks = [], calls = [];
  const state = {pool:[],sequence:1,peers:[peer]};
  function append(txs=[],branch=0) {
    const h = blocks.length;
    const reward = tx(hex(branch+h),null,[[h===0?genesis:h===1?alice:miner,REWARD]]);
    const block = {height:h,hash:h===0?GENESIS:hex(10000+branch+h),previousblockhash:blocks.at(-1)?.hash,
      time:1231006505+600*h,size:250,weight:1000,nTx:txs.length+1,tx:[reward,...txs],hex:marker};
    blocks.push(block);
    return block;
  }
  while (blocks.length<=height) append();
  function answer(method,...args) {
    switch (method) {
      case 'getblockchaininfo': return {chain:'regtest',pruned:false,initialblockdownload:false,
        blocks:blocks.length-1,bestblockhash:blocks.at(-1).hash};
      case 'getnetworkinfo': return {version:320100,connections:state.peers.length};
      case 'getpeerinfo': return state.peers;
      case 'getblockhash': return blocks[args[0]]?.hash;
      case 'help': assert.deepEqual(args,['getnewqbitaddress']); return 'getnewqbitaddress "label"';
      case 'getmempoolinfo': return {loaded:true};
      case 'getrawmempool':
        assert.deepEqual(args,[false,true]);
        return {txids:state.pool.map(t=>t.txid),mempool_sequence:state.sequence};
      case 'getrawtransaction':
        assert.deepEqual(args,[args[0],true]);
        return state.pool.find(t=>t.txid===args[0]);
      case 'getblock': {
        assert.deepEqual(args,[args[0],2]);
        const row = blocks.find(b=>b.hash===args[0]);
        return {...row,confirmations:blocks.length-row.height};
      }
      default: assert.fail('Unexpected explorer RPC');
    }
  }
  const rpc = async (method,...args)=>{
    calls.push([method,...args]);
    const row = structuredClone(answer(method,...args));
    return state.intercept ? state.intercept(method,row,...args) : row;
  };
  const index = new NativeIndex(rpc);
  return {blocks,calls,state,append,index,rpc,find:q=>index.view({q})};
}

test('a restarted observer rechecks the live chain and pool without fetching the return block twice', async () => {
  const { rpc, state, calls, append, blocks } = fixture(101);
  const observe = observeSpend(rpc);
  const feeSats = 2910;
  const credit = { txid: hex(7001), inputTxid: hex(1), inputVout: 0, address: bridge,
    amountSats: 7 * COIN, changeAddress: 'qbcrt1z' + 'g'.repeat(58),
    changeSats: 43 * COIN - feeSats, feeSats, vsize: 1455 };
  const spend = { txid: hex(7002), inputTxid: credit.txid, inputVout: 0, address: bob,
    amountSats: 250_000_000, changeAddress: 'qbcrt1z' + 'h'.repeat(58),
    changeSats: 450_000_000 - feeSats, feeSats, vsize: 1455 };
  const decoded = payment => tx(payment.txid, [[payment.inputTxid, 0]],
    [[payment.address, payment.amountSats], [payment.changeAddress, payment.changeSats]]);
  const peers = [peer, { ...peer, addr: '127.0.0.1:18003' }];
  function read(pool, payment, connections = 2) {
    const { height, hash: tip } = blocks.at(-1);
    state.peers = peers.slice(0, connections);
    state.pool = pool;
    return observe({ height, tip, pending: pool.length, connections }, credit, payment);
  }

  await read([decoded(credit)]);
  append([decoded(credit)]);
  await read([]);
  await read([decoded(spend)], spend);
  append([decoded(spend)]);
  await read([], spend, 1);
  blocks.pop();
  append([], 2000);
  append([], 2000);
  await read([decoded(spend)], spend);
  append([decoded(spend)], 2000);
  const first = await read([], spend);
  assert.equal(first.readBlocks, 1);

  calls.length = 0;
  assert.deepEqual(await read([], spend), { ...first, readBlocks: 0 });
  const count = method => calls.filter(([name]) => name === method).length;
  assert.equal(count('getblockchaininfo'), 2);
  assert.equal(count('getrawmempool'), 2);
  assert.equal(count('getblock'), 0);

  // Never use a cached confirmation after a failed refresh or a second fork.
  state.intercept = () => { throw new Error('unavailable'); };
  await assert.rejects(read([], spend), /could not refresh/);
  state.intercept = undefined;
  assert.deepEqual(await read([], spend), { ...first, readBlocks: 0 });
  blocks.pop();
  append([], 3000);
  await assert.rejects(read([], spend), assert.AssertionError);
});

test('native index excludes genesis, tracks next-block coinbase maturity and needs no wallet',async()=>{
  const {index,find,append,state} = fixture(99);
  assert.throws(()=>index.view());
  await index.refresh();
  assert.equal(find(hex(0)).item.coinbase,true);
  assert.equal(find(genesis).type,'missing');
  assert.deepEqual(find(alice).item,{address:alice,balanceSats:REWARD,spendableSats:0,
    immatureSats:REWARD,pendingSats:0,receivedSats:REWARD,sentSats:0,txCount:1});
  const {parent} = pair();
  state.pool = [parent];
  await assert.rejects(index.refresh());
  assert.equal(find(alice).item.immatureSats,REWARD);
  state.pool = [];
  append();
  await index.refresh();
  assert.equal(find(hex(1)).item.confirmations,100);
  assert.equal(find(alice).item.spendableSats,REWARD);
  assert.equal(find(alice).item.immatureSats,0);
  assert.equal(find(miner).item.immatureSats,99*REWARD);
  state.pool = [parent];
  await index.refresh();
  assert.equal(find(alice).item.spendableSats,0);
  assert.equal(find(alice).item.balanceSats,REWARD);
  assert.equal(find(alice).item.pendingSats,CHANGE-REWARD);
});

test('native index checks historical coinbase maturity at the spending block',async()=>{
  const {index,append} = fixture(99);
  append([pair().parent]); // Height 100 is one block too early to spend height 1.
  append();
  append();
  await assert.rejects(index.refresh());
  assert.throws(()=>index.view());
});

test('native index sorts a reversed pending pair, preserves one cent plus one sat and credits only once',async()=>{
  const {index,find,state,append} = fixture();
  const {parent,child} = pair();
  state.pool = [child,parent];
  const info = await index.refresh();
  assert.equal(info.pending,2);
  assert.deepEqual(index.view().transactions.slice(0,2).map(t=>t.txid),[child.txid,parent.txid]);
  assert.deepEqual(find(bridge).item,{address:bridge,balanceSats:0,spendableSats:0,
    immatureSats:0,pendingSats:0,receivedSats:0,sentSats:0,txCount:2});
  assert.deepEqual(find(bob).item,{address:bob,balanceSats:0,spendableSats:0,
    immatureSats:0,pendingSats:CREDIT,receivedSats:0,sentSats:0,txCount:1});
  assert.equal(find(parent.txid).item.feeSats,500);
  assert.equal(find(child.txid).item.feeSats,300);
  assert.equal(find(child.txid).item.blockHash,null);
  assert.deepEqual(find(child.txid).item.inputs,[{txid:parent.txid,vout:0,address:bridge,sats:BRIDGE}]);
  assert.deepEqual(find(child.txid).item.outputs.map(o=>o.sats),[1_000_000,1]);
  const tip = append([parent,child]);
  state.pool = [];
  await index.refresh();
  assert.equal(find(child.txid).item.blockHash,tip.hash);
  assert.equal(find(child.txid).item.confirmations,1);
  assert.deepEqual(find(bob).item,{address:bob,balanceSats:CREDIT,spendableSats:CREDIT,
    immatureSats:0,pendingSats:0,receivedSats:CREDIT,sentSats:0,txCount:1});
  assert.equal(find(alice).item.balanceSats,CHANGE);
  assert.equal(find(alice).item.sentSats,REWARD);
  assert.equal(find(alice).item.receivedSats,REWARD+CHANGE);
  assert.equal(find(bridge).item.sentSats,BRIDGE);
  assert.equal(find(bridge).item.receivedSats,BRIDGE);
});

test('native index rejects duplicate spends, unknown inputs, cycles, inflation and mined pool entries',async()=>{
  const {index,find,state} = fixture();
  await index.refresh();
  const {parent,child} = pair();
  const conflict = tx(hex(7003),[[hex(1),0]],[[bob,REWARD-100]]);
  const cycle = tx(parent.txid,[[child.txid,0]],[[bridge,BRIDGE]]);
  for (const pool of [[parent,conflict],[parent,parent],[child],[cycle,child],
    [tx(hex(7004),[[hex(1),0],[hex(1),0]],[[bob,REWARD]])],
    [tx(hex(7005),[[hex(0),0]],[[bob,CREDIT]])],
    [tx(hex(7006),[[hex(1),0]],[[bob,REWARD+1]])],
    [{...parent,blockhash:hex(11111)}],[{...parent,confirmations:1}]]) {
    state.pool = pool;
    await assert.rejects(index.refresh());
    assert.equal(index.view().info.stale,true);
    assert.equal(find(alice).item.spendableSats,REWARD);
    assert.equal(find(bob).type,'missing');
  }
});

test('native index replaces orphaned payments and restores balance across equal-height and shorter forks',async()=>{
  const {index,find,blocks,state,append,calls} = fixture();
  const {parent,child} = pair();
  const orphan = append([parent,child]);
  await index.refresh();
  assert.equal(find(bob).item.balanceSats,CREDIT);
  calls.length = 0;
  blocks.pop();
  const replacement = append([],2000);
  await index.refresh();
  assert.deepEqual(calls.filter(c=>c[0]==='getblock'),[['getblock',replacement.hash,2]]);
  assert.equal(find('101').item.hash,replacement.hash);
  for (const q of [orphan.hash,orphan.tx[0].txid,parent.txid,child.txid,bridge,bob])
    assert.equal(find(q).type,'missing');
  assert.equal(find(alice).item.spendableSats,REWARD);
  blocks.pop();
  state.pool = [parent,child];
  await index.refresh();
  assert.equal(find('101').type,'missing');
  assert.equal(find(bob).item.balanceSats,0);
  assert.equal(find(bob).item.pendingSats,CREDIT);
  assert.equal(find(child.txid).item.confirmations,0);
});

test('native index coalesces reads, skips unchanged state, tracks peers and recovers from a failed refresh',async()=>{
  const {index,find,state,calls} = fixture();
  const {parent,child} = pair();
  state.pool = [parent,child];
  const first = index.refresh();
  assert.equal(first,index.refresh());
  const before = await first;
  before.height = -1;
  assert.equal(index.view().info.height,100);
  calls.length = 0;
  state.peers = [];
  state.pool.reverse();
  const after = await index.refresh();
  assert.equal(after.peers,0);
  assert.ok(!calls.some(([m])=>m==='getblock' || m==='getrawtransaction'));
  state.intercept = ()=>{ throw new Error(marker); };
  await assert.rejects(index.refresh(),err=>!String(err).includes(marker));
  assert.equal(find(bob).info.stale,true);
  assert.equal(find(bob).item.pendingSats,CREDIT);
  state.intercept = undefined;
  assert.equal((await index.refresh()).stale,false);
  // A regenerated mempool may reuse the same sequence for a different set.
  state.pool = [parent];
  await index.refresh();
  assert.equal(find(bob).type,'missing');
  assert.equal(find(bridge).item.pendingSats,BRIDGE);
});

test('native index refuses changed tip or pool while building a new snapshot',async()=>{
  for (const target of ['getblockchaininfo','getrawmempool']) {
    const {index,state,append,find} = fixture(3);
    const prior = await index.refresh();
    append();
    let reads = 0;
    state.intercept = (method,row)=>{
      if (method===target && ++reads===2) {
        if (method==='getblockchaininfo') row.bestblockhash = hex(999999);
        else row.mempool_sequence++;
      }
      return row;
    };
    await assert.rejects(index.refresh());
    assert.equal(index.view().info.tip,prior.tip);
    assert.equal(find('4').type,'missing');
    assert.equal(index.view().info.stale,true);
    state.intercept = undefined;
    assert.equal((await index.refresh()).height,4);
  }
});

test('native index never reuses an unchanged tip for a different height',async()=>{
  const {index,state} = fixture(3);
  await index.refresh();
  state.intercept = (method,row)=>method==='getblockchaininfo'?{...row,blocks:4}:row;
  await assert.rejects(index.refresh());
  assert.equal(index.view().info.height,3);
  assert.equal(index.view().info.stale,true);
});

test('native index refuses malformed private network, chain, block and pool anchors',async()=>{
  for (const [target,change] of [
    ['getnetworkinfo',r=>({...r,version:310000})],
    ['getnetworkinfo',r=>({...r,connections:2})],
    ['getpeerinfo',()=>[{...peer,addr:'127.0.0.2:1000'}]],
    ['getpeerinfo',()=>[{...peer,addrbind:'127.0.0.1:65536'}]],
    ['help',()=> 'getnewaddress'],
    ['getblockchaininfo',r=>({...r,chain:'main'})],
    ['getblockchaininfo',r=>({...r,pruned:true})],
    ['getblockchaininfo',r=>({...r,blocks:4096})],
    ['getblockchaininfo',r=>({...r,bestblockhash:hex(41)})],
    ['getblockhash',()=>hex(9999)],
    ['getblock',r=>({...r,confirmations:'3'})],
    ['getblock',r=>({...r,confirmations:111})],
    ['getblock',r=>({...r,previousblockhash:hex(8888)})],
    ['getblock',r=>({...r,nTx:r.nTx+1})],
    ['getmempoolinfo',()=>({loaded:false})],
    ['getrawmempool',r=>({...r,mempool_sequence:-1})],
    ['getrawmempool',r=>({...r,txids:Array.from({length:1001},(_,n)=>hex(n))})],
  ]) {
    const {index,state} = fixture(2);
    state.intercept = (method,row)=>method===target?change(row):row;
    await assert.rejects(index.refresh(),target+' rejected');
    assert.throws(()=>index.view());
  }
});

test('native index rejects imprecise amounts and malformed output positions',async()=>{
  for (const values of [{value:1e-9},{value:-1},{value:'1'},{value:NaN},{value:21_000_001},{n:2}]) {
    const {index,blocks} = fixture(2);
    Object.assign(blocks[1].tx[0].vout[0],values);
    await assert.rejects(index.refresh());
  }
});

test('native index paginates block, address and transaction histories and clones public fields only',async()=>{
  const {index,find,append} = fixture();
  const txs = [];
  let previous = hex(1);
  for (let n=1;n<=13;n++) {
    const id = hex(9000+n);
    txs.push(tx(id,[[previous,0]],[[alice,REWARD-n*100]]));
    previous = id;
  }
  const tip = append(txs);
  await index.refresh();
  const summary = index.view();
  assert.equal(summary.blocks.length,6);
  assert.equal(summary.transactions.length,6);
  const blocks = index.view({list:'blocks',page:'2'});
  assert.equal(blocks.rows[0].height,89);
  assert.equal(blocks.pages,9);
  const last = index.view({list:'transactions',page:999});
  assert.deepEqual([last.total,last.page,last.pages,last.rows.length],[115,10,10,7]);
  const block = find(' 101 ');
  assert.deepEqual(find(tip.hash.toUpperCase()),block);
  assert.equal(block.total,14);
  assert.equal(block.transactions.length,12);
  assert.deepEqual(index.view({q:'101',page:2}).transactions.map(t=>t.txid),txs.slice(11).map(t=>t.txid));
  const address = find(alice.toUpperCase());
  assert.equal(address.total,14);
  assert.deepEqual(address.transactions.map(t=>t.txid),txs.slice(-12).reverse().map(t=>t.txid));
  assert.deepEqual(index.view({q:alice,page:2}).transactions.map(t=>t.txid),[txs[0].txid,hex(1)]);
  assert.equal(find(previous.toUpperCase()).item.txid,previous);
  assert.equal(find('0001').type,'missing');
  assert.equal(find('not a transaction').type,'missing');
  for (const q of [1,null,{},'x'.repeat(129)]) assert.throws(()=>find(q));
  for (const view of [summary,blocks,last,block,address,find(previous),find('0')]) {
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes(marker));
    assert.doesNotMatch(serialized,/"(?:hex|scriptPubKey|scriptSig|txinwitness|asm|addrbind|subver)":/);
    assert.ok(!serialized.includes(peer.addr));
  }
  address.transactions[0].outputs[0].sats = 0;
  address.info.stale = true;
  assert.equal(find(previous).item.outputs[0].sats,REWARD-1300);
  assert.equal(index.view().info.stale,false);
});

test('native index resolves both branches of a pending split before applying their shared child',async()=>{
  const {index,state,find} = fixture();
  const {parent} = pair();
  const left = tx(hex(8011),[[parent.txid,0]],[[bob,BRIDGE-200]]);
  const right = tx(hex(8012),[[parent.txid,1]],[[bob,CHANGE-300]]);
  const joined = tx(hex(8013),[[right.txid,0],[left.txid,0]],[[alice,REWARD-1400]]);
  state.pool = [joined,left,right,parent];
  await index.refresh();
  assert.equal(find(joined.txid).item.feeSats,400);
  assert.equal(find(bob).item.pendingSats,0);
  assert.equal(find(bob).item.txCount,3);
  assert.equal(find(alice).item.pendingSats,-1400);
  assert.equal(find(alice).item.spendableSats,0);
  const pending = index.view().transactions.slice(0,4);
  assert.deepEqual(pending.map(t=>t.txid),[joined.txid,right.txid,left.txid,parent.txid]);
  assert.ok(!JSON.stringify(pending).includes(marker));
});

test('native index keeps an output with no decoded address visible without crediting a script',async()=>{
  const {index,state,find} = fixture();
  const legacy = 'm'+'B'.repeat(33);
  const message = tx(hex(8000),[[hex(1),0]],[[legacy,REWARD-500],[undefined,0]]);
  state.pool = [message];
  await index.refresh();
  assert.equal(find(legacy).item.pendingSats,REWARD-500);
  assert.equal(find(legacy.toLowerCase()).type,'missing');
  assert.deepEqual(find(message.txid).item.outputs[1],{vout:1,address:null,sats:0});
  assert.ok(!JSON.stringify(find(message.txid)).includes(marker));
});
