// Fail-closed API checks. The end-to-end path with signed payments runs in
// core/check-pair-crash.mjs against a real disconnected daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverPair } from '../core/recover-pair.mjs';

const ids = ['ab'.repeat(32),'cd'.repeat(32)];
const opts = {confirm:true};
const args = ['sender','receiver',...ids,opts];
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';

function fixture() {
  const calls = [];
  const info = walletname=>({walletname,private_keys_enabled:true,unlocked_until:0,
    external_signer:false,scanning:false});
  const state = {
    net:{version:320100,networkactive:false,connections:0},peers:[],
    chain:{chain:'regtest',bestblockhash:'ef'.repeat(32),initialblockdownload:false,pruned:false},
    block:genesis,pool:{loaded:true},sender:info('sender'),receiver:info('receiver'),
    help:{getnewqbitaddress:'getnewqbitaddress ( "label" )',addnode:'addnode "node" "command"'},
  };
  const rpc = async (method,arg)=>{
    calls.push(method);
    return ({getnetworkinfo:state.net,getpeerinfo:state.peers,getblockchaininfo:state.chain,
      getblockhash:state.block,help:state.help[arg],getmempoolinfo:state.pool})[method];
  };
  rpc.wallet = name=>async method=>{
    calls.push(name+'/'+method);
    if (method === 'getwalletinfo') return state[name];
    throw new Error('private wallet diagnostic');
  };
  return {rpc,state,calls};
}

test('recoverPair requires distinct explicit wallets and IDs, with no raw input or implied consent',async()=>{
  const {calls,rpc} = fixture();
  for (const bad of [
    ['sender','sender',...ids],['/tmp/f','receiver',...ids],['sender','receiver',ids[0],ids[0]],
    ['sender','receiver',ids[0].toUpperCase(),ids[1]],['sender','receiver',...ids,null],
    ['sender','receiver',...ids,{confirm:1}],['sender','receiver',...ids,{hex:'00',confirm:true}],
    ['sender','receiver',...ids,Object.create(opts)],['sender','receiver',...ids,{get confirm(){return true;}}],
    [...args,'00'],
  ]) await assert.rejects(recoverPair(rpc,...bad),/Invalid recovery/);
  assert.deepEqual(calls,[]);
});

test('recoverPair refuses any connected, unready, incompatible or wire profile before wallet reads',async()=>{
  for (const mutate of [s=>s.net.networkactive=true,s=>s.net.connections++,s=>s.peers.push({}),
    s=>s.net.version--,s=>s.chain.pruned=true,s=>s.chain.chain='main',s=>s.chain.initialblockdownload=true,
    s=>s.block=ids[0],s=>s.pool.loaded=false,s=>s.help.addnode='unknown',s=>s.help.getnewqbitaddress='unknown']) {
    const {calls,rpc,state} = fixture();
    mutate(state);
    await assert.rejects(recoverPair(rpc,...args),/Could not verify/);
    assert.ok(!calls.some(c=>c.includes('/') || c === 'sendrawtransaction'));
  }
});

test('recoverPair checks both encrypted wallet identities and refuses unlocked or scanning wallets',async()=>{
  for (const who of ['sender','receiver']) {
    for (const change of [{walletname:'unrelated'},{unlocked_until:1},{unlocked_until:undefined},
      {external_signer:true},{private_keys_enabled:false},{scanning:{progress:0.5}}]) {
      const {calls,rpc,state} = fixture();
      Object.assign(state[who],change);
      await assert.rejects(recoverPair(rpc,...args),/Could not verify/);
      assert.equal(calls.at(-1),who+'/getwalletinfo');
    }
  }
});

test('recoverPair keeps wallet diagnostics out of operator-facing errors',async()=>{
  const {calls,rpc} = fixture();
  await assert.rejects(recoverPair(rpc,...args),err=>
    err.message.startsWith('Could not verify') && !err.message.includes('private wallet diagnostic'));
  assert.equal(calls.at(-1),'sender/gettransaction');
  assert.ok(!calls.includes('sendrawtransaction'));
});
