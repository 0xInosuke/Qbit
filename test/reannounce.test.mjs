import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { reannounce } from '../core/reannounce.mjs';
import { returnSender, trackReturnLink } from '../lab/return-relay.mjs';

// Synthetic responses exercise admission guards. Real signatures and peer
// delivery are covered separately by the native private network checks.
const sha = bytes=>createHash('sha256').update(bytes).digest();
const txid = 'ab'.repeat(32);
const prevId = 'bc'.repeat(32);
const other = 'cd'.repeat(32);
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const raw = '02000000'+'77'.repeat(5403);
const wtxid = sha(sha(Buffer.from(raw,'hex'))).reverse().toString('hex');
const address = 'qbcrt1z'+'q'.repeat(58);

function fixture() {
  const key = 'f0'.repeat(1952);
  const tx = {
    txid,wtxid,hex:raw,amount:-7,fee:-0.0000291,confirmations:0,trusted:true,
    mempoolconflicts:[],walletconflicts:[],alternate_wtxids:[],
    details:[{category:'send',vout:0,address,amount:-7,fee:-0.0000291,abandoned:false}],
    decoded:{txid,hash:wtxid,version:2,vsize:1455,
      vin:[{txid:prevId,vout:0,scriptSig:{hex:''},txinwitness:['f1'.repeat(3309),key]}],
      vout:[{n:0,scriptPubKey:{address,hex:'5220'+other},value:7},
        {n:1,scriptPubKey:{hex:'5220'+prevId},value:42.9999709,ischange:true}]},
  };
  const prev = {txid:prevId,confirmations:101,details:[{category:'generate',vout:0,amount:50}],
    decoded:{vout:[{n:0,value:50,scriptPubKey:{hex:'5220'+sha(Buffer.from(key,'hex')).toString('hex')}}]}};
  const entry = {wtxid,fees:{base:0.0000291},vsize:1455};
  const info = {walletname:'sender',private_keys_enabled:true,unlocked_until:0,scanning:false};
  const net = {networkactive:true,connections:1,version:320100};
  const peer = {addr:'127.0.0.1:20000',addrbind:'127.0.0.1:21000',relaytxes:true,version:70016};
  const chain = {chain:'regtest',pruned:false,initialblockdownload:false};
  const sent = [], calls = [];
  const state = {tx,prev,entry,raw,info,net,peer,chain,genesis,sent,calls};
  const rpc = async (method,...args)=>{
    calls.push(method);
    switch (method) {
      case 'getnetworkinfo': return net;
      case 'getblockchaininfo': return chain;
      case 'getblockhash': assert.deepEqual(args,[0]); return state.genesis;
      case 'help': assert.deepEqual(args,['getnewqbitaddress']); return 'getnewqbitaddress ( "label" )';
      case 'getpeerinfo': return [peer];
      case 'getmempoolentry': assert.deepEqual(args,[txid]); return state.entry;
      case 'getrawtransaction': assert.deepEqual(args,[txid]); return state.raw;
      case 'sendrawtransaction': sent.push(args); return txid;
      default: assert.fail('Unexpected node call '+method);
    }
  };
  rpc.wallet = name=>async (method,...args)=>{
    assert.equal(name,'sender');
    calls.push(method);
    if (method === 'getwalletinfo') return info;
    assert.equal(method,'gettransaction');
    if (args[0] === prevId) return prev;
    assert.equal(args[0],txid);
    return args.length === 1 ? (state.changed ?? tx) : tx;
  };
  return {...state,rpc,state};
}

test('reannounce previews without submitting and confirms exactly one unchanged transaction without unlocking',async ()=>{
  const {rpc,calls,sent} = fixture();
  const preview = await reannounce(rpc,'sender',txid);
  assert.deepEqual(preview,{txid,announced:false,amountSats:700000000,feeSats:2910,vsize:1455,peers:1});
  assert.deepEqual(sent,[]);
  const result = await reannounce(rpc,'sender',txid,{confirm:true});
  assert.deepEqual(result,{...preview,announced:true});
  assert.deepEqual(sent,[[raw]]);
  assert.equal(calls.at(-1),'sendrawtransaction');
  assert.ok(!calls.some(m=>['walletpassphrase','walletlock','sendqbit'].includes(m)));
  assert.equal(JSON.stringify(result).includes(raw),false);
});

function recoveredSender(onSend = reply => reply) {
  const { rpc, sent, state } = fixture();
  const node = async (method, ...args) => {
    if (method === 'getrawmempool') return { txids: [txid], mempool_sequence: 2 };
    const reply = await rpc(method, ...args);
    return method === 'sendrawtransaction' ? onSend(reply) : reply;
  };
  node.wallet = rpc.wallet;
  const sender = returnSender(node, 'sender', {
    txid, signedDigest: sha(Buffer.from(raw, 'hex')).toString('hex'),
    amountSats: 700000000, feeSats: 2910, vsize: 1455,
  });
  return { sender, sent, state };
}

test('a deferred request reserves the first retry and dispatches once on a fresh peer', async () => {
  const { sender, sent, state } = recoveredSender();
  let checked = 0;
  const next = { replaced: true, async unsent() { checked++; } };
  await assert.rejects(sender.release(next), assert.AssertionError);
  const [queued] = await Promise.all([
    sender.defer(),
    assert.rejects(sender.request('retry'), assert.AssertionError),
    assert.rejects(sender.defer(), assert.AssertionError),
    assert.rejects(sender.release(next), assert.AssertionError),
  ]);
  const identity = { txid, signedDigest: sha(Buffer.from(raw, 'hex')).toString('hex'),
    previewOnly: true, explicitRetry: true, delivery: 'unknown' };
  assert.deepEqual(queued, { ...identity, dispatchDeferred: true, sendCalls: 0 });
  assert.deepEqual(sender.counters(), { announcement: 'retry', dispatchDeferred: true, sendCalls: 0 });
  await assert.rejects(sender.release({ ...next, replaced: false }), assert.AssertionError);
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
  assert.deepEqual(sent, []);
  const [result] = await Promise.all([
    sender.release(next),
    assert.rejects(sender.release(next), assert.AssertionError),
  ]);
  assert.deepEqual(result, { ...identity, replyWithheld: true, sendCalls: 1, samePeer: true });
  assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: 1, replyWithheld: true });
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
  assert.equal(checked, 1);
  assert.deepEqual(sent, [[raw]]);
  assert.ok(!state.calls.includes('walletpassphrase'));
});

test('a rejected preview never arms a deferred dispatch even when the wallet later recovers', async () => {
  const { sender, sent, state } = recoveredSender();
  state.tx.trusted = false;
  await assert.rejects(sender.defer(), /pending native Qbit wallet payment/);
  state.tx.trusted = true;
  const next = { replaced: true, async unsent() {} };
  await assert.rejects(sender.release(next), assert.AssertionError);
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
  await assert.rejects(sender.defer(), assert.AssertionError);
  assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: 0 });
  assert.deepEqual(sent, []);
});

test('release rechecks the original signed payment, fee and wallet state after reconnecting', async () => {
  for (const mutate of [
    state => { state.raw += '00'; },
    state => { state.entry.fees.base = 0.01; },
    state => { state.tx.confirmations = 1; },
    state => { state.tx.walletconflicts = [other]; },
  ]) {
    const { sender, sent, state } = recoveredSender();
    const next = { replaced: true, async unsent() {} };
    await sender.defer();
    mutate(state);
    await assert.rejects(sender.release(next));
    await assert.rejects(sender.release(next), assert.AssertionError);
    await assert.rejects(sender.request('retry'), assert.AssertionError);
    assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: 0 });
    assert.deepEqual(sent, []);
  }
});

test('a failed peer check or RPC error consumes the deferred request without reporting success', async () => {
  for (const stale of [true, false]) {
    const { sender, sent } = recoveredSender(() => { throw new Error('RPC failed'); });
    const next = { replaced: true, async unsent() {
      if (stale) throw new Error('stale peer');
    } };
    await sender.defer();
    await assert.rejects(sender.release(next), stale ? /stale peer/ : /RPC failed/);
    await assert.rejects(sender.release(next), assert.AssertionError);
    await assert.rejects(sender.reissue(next, true), assert.AssertionError);
    assert.deepEqual(sent, stale ? [] : [[raw]]);
    assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: sent.length });
  }
});

test('a concurrent request and a lost reply cannot trigger a second wallet submission', async () => {
  for (const kind of ['release', 'retry']) {
    const { sender, sent } = recoveredSender(() => { throw new Error('lost reply'); });
    await Promise.all([
      assert.rejects(sender.request(kind), /lost reply/),
      assert.rejects(sender.request('retry'), assert.AssertionError),
    ]);
    await assert.rejects(sender.request('release'), assert.AssertionError);
    assert.deepEqual(sender.counters(), { announcement: kind, sendCalls: 1 });
    assert.deepEqual(sent, [[raw]]);
  }
});

test('withholding the daemon reply leaves delivery unknown and consumes the send allowance', async () => {
  const { sender, sent } = recoveredSender();
  const attempt = await sender.request('retry', { withholdReply: true });
  assert.deepEqual(attempt, {
    txid, signedDigest: sha(Buffer.from(raw, 'hex')).toString('hex'), previewOnly: true,
    explicitRetry: true, replyWithheld: true, delivery: 'unknown', sendCalls: 1,
  });
  await assert.rejects(sender.request('retry'), assert.AssertionError);
  await assert.rejects(sender.request('release'), assert.AssertionError);
  assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: 1, replyWithheld: true });
  assert.deepEqual(sent, [[raw]]);
});

test('a separate opt-in permits only one identical submission on a replacement connection', async () => {
  const { sender, sent } = recoveredSender();
  let checked = 0;
  const next = { replaced: true, async retryTraffic() { checked++; return 0; } };
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
  await sender.request('retry', { withholdReply: true });
  for (const value of [undefined, false, 1, 'true']) {
    await assert.rejects(sender.reissue(next, value), assert.AssertionError);
  }
  await assert.rejects(sender.reissue({ ...next, replaced: false }, true), assert.AssertionError);
  const [second] = await Promise.all([
    sender.reissue(next, true),
    assert.rejects(sender.reissue(next, true), assert.AssertionError),
  ]);
  assert.equal(second.delivery, 'unknown');
  assert.equal(second.sendCalls, 2);
  assert.equal(checked, 1);
  assert.deepEqual(sent, [[raw], [raw]]);
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
});

test('a failed link check or a missing second response cannot authorize another submission', async () => {
  for (const failBeforeSend of [true, false]) {
    let calls = 0;
    const { sender, sent } = recoveredSender(reply => {
      if (++calls === 2) throw new Error('second response missing');
      return reply;
    });
    const next = { replaced: true, async retryTraffic() {
      if (failBeforeSend) throw new Error('stale peer');
      return 0;
    } };
    await sender.request('retry', { withholdReply: true });
    await assert.rejects(sender.reissue(next, true), failBeforeSend ? /stale peer/ : /second response/);
    await assert.rejects(sender.reissue(next, true), assert.AssertionError);
    assert.equal(sent.length, failBeforeSend ? 1 : 2);
    assert.equal(sender.counters().sendCalls, sent.length);
  }
});

// Drive the real peer tracker across a cut. The first counter sample can
// be empty even though the second one sees a transfer on the same peer.
async function replacementPeer() {
  const spend = { txid, signedDigest: sha(Buffer.from(raw, 'hex')).toString('hex') };
  const peer = id => ({ id, version: 70016, relaytxes: true, inbound: false,
    bytesrecv_per_msg: {}, bytessent_per_msg: {} });
  const state = { peers: [peer(1)], raw, sequence: 2 };
  const rpc = async method => {
    switch (method) {
      case 'getpeerinfo': return state.peers;
      case 'getnetworkinfo': return { networkactive: false, connections: 0 };
      case 'getrawmempool': return { txids: [txid], mempool_sequence: state.sequence };
      case 'getrawtransaction':
        state.onRead?.(state.peers[0]);
        return state.raw;
      default: assert.fail(method);
    }
  };
  const original = await trackReturnLink(rpc, spend, false);
  await original.held();
  state.peers = [];
  await original.detached();
  state.peers = [peer(2)];
  return { state, next: await original.replace() };
}

test('a transaction sent during the last wallet check cancels the ordinary fallback without asserting delivery', async () => {
  const { state, next } = await replacementPeer();
  const { sender, sent } = recoveredSender();
  await sender.request('retry', { withholdReply: true });
  assert.equal(await next.retryTraffic(), 0);
  state.onRead = peer => { peer.bytessent_per_msg.tx = 5428; };
  const [guard] = await Promise.all([
    sender.reissue(next, true),
    assert.rejects(sender.reissue(next, true), assert.AssertionError),
  ]);
  assert.deepEqual(guard, {
    txid, signedDigest: sha(Buffer.from(raw, 'hex')).toString('hex'), previewOnly: true,
    explicitRetry: true, samePeer: true, sendCalls: 1, delivery: 'unknown', retrySuppressed: true,
    sequence: 2, txReceivedBytes: 0, txSentBytes: 5428,
  });
  assert.deepEqual(sent, [[raw]]);
  await assert.rejects(sender.reissue(next, true), assert.AssertionError);
  assert.equal((await next.traffic()).delivery, 'unknown');
  await assert.rejects(next.retryTraffic(), assert.AssertionError);
});

test('inconsistent traffic, peer changes and altered pending payments never trigger a second send', async () => {
  for (const change of [
    s => { s.peers[0].bytesrecv_per_msg.tx = 5428; },
    s => { s.peers[0].bytessent_per_msg.tx = 1; },
    s => { s.peers[0].bytessent_per_msg.tx = 10856; },
    s => { s.peers[0].bytessent_per_msg.tx = 5428; s.onRead = p => { p.bytessent_per_msg.tx = 0; }; },
    s => { s.onRead = p => { p.id++; }; },
    s => { s.onRead = () => { s.peers = []; }; },
    s => { s.peers.push(s.peers[0]); },
    s => { s.raw += '00'; },
    s => { s.sequence++; },
  ]) {
    const { state, next } = await replacementPeer();
    const { sender, sent } = recoveredSender();
    await sender.request('retry', { withholdReply: true });
    change(state);
    await assert.rejects(sender.reissue(next, true), assert.AssertionError);
    await assert.rejects(sender.reissue(next, true), assert.AssertionError);
    assert.deepEqual(sent, [[raw]]);
  }
});

test('post-check injection requires the original replacement link and fails closed on missing traffic', async () => {
  for (const delivered of [true, false]) {
    const { state, next } = await replacementPeer();
    const { sender, sent } = recoveredSender();
    await sender.defer();
    await assert.rejects(sender.release(next, { race: 1 }), assert.AssertionError);
    await sender.release(next, { race: true });
    await assert.rejects(sender.reissue({ ...next }, true), assert.AssertionError);
    if (delivered) {
      state.peers[0].bytessent_per_msg.tx = 5428;
      assert.equal((await sender.reissue(next, true)).retrySuppressed, true);
    } else {
      await assert.rejects(sender.reissue(next, true), /Expected the delayed transfer/);
    }
    await assert.rejects(sender.reissue(next, true), assert.AssertionError);
    assert.deepEqual(sent, [[raw]]);
  }
});

test('an unexpected daemon result or RPC error cannot count as a withheld success', async () => {
  const failure = new Error('Test adapter withheld the local send reply');
  for (const [onSend, expected] of [[() => other, assert.AssertionError], [() => { throw failure; }, failure]]) {
    const { sender, sent } = recoveredSender(onSend);
    await assert.rejects(sender.request('retry', { withholdReply: true }), expected);
    await assert.rejects(sender.request('retry'), assert.AssertionError);
    assert.deepEqual(sender.counters(), { announcement: 'retry', sendCalls: 1 });
    assert.deepEqual(sent, [[raw]]);
  }
});

test('reannounce rejects ambiguous confirmation, wallet names and invalid transaction IDs before any RPC',async ()=>{
  const {rpc,calls} = fixture();
  for (const args of [
    ['../temp',txid],['',txid],['a'.repeat(65),txid],['sender',txid.toUpperCase()],['sender',txid+'00'],
    ['sender',null],['sender',txid,null],['sender',txid,{confirm:1}],['sender',txid,{confirm:'true'}],
    ['sender',txid,{confirm:true,fee:5}],['sender',txid,Object.create({confirm:true})],
  ]) await assert.rejects(reannounce(rpc,...args));
  assert.deepEqual(calls,[]);
});

async function refusal(mutations) {
  for (const mutate of mutations) {
    const {state,rpc,sent} = fixture();
    mutate(state);
    await assert.rejects(reannounce(rpc,'sender',txid,{confirm:true}),String(mutate));
    assert.deepEqual(sent,[]);
  }
}

test('reannounce requires the active Qbit lab and a negotiated loopback transaction peer',async ()=>{
  await refusal([
    s=>s.genesis=other, s=>s.chain.chain='main', s=>s.net.version=310000, s=>s.net.networkactive=false,
    s=>s.chain.pruned=true, s=>s.chain.initialblockdownload=true, s=>s.net.connections=0,
    s=>s.peer.addr='127.0.0.2:31000', s=>s.peer.addrbind='0.0.0.0:50000', s=>s.peer.addr='127.0.0.1:65536',
    s=>s.peer.version=0, s=>s.peer.relaytxes=false,
  ]);
});

test('reannounce refuses unrelated wallets, incoming payments, conflicts and changed confirmation state',async ()=>{
  await refusal([
    s=>s.info.walletname='other', s=>s.info.private_keys_enabled=false, s=>s.info.external_signer=true,
    s=>s.info.scanning={}, s=>delete s.info.unlocked_until, s=>s.tx.trusted=false, s=>s.tx.txid=other,
    s=>s.tx.amount=7, s=>s.tx.details[0].category='receive', s=>s.tx.details[0].abandoned=true,
    s=>s.tx.confirmations=-1, s=>s.tx.confirmations=1, s=>s.tx.blockhash=other,
    s=>s.tx.walletconflicts=[other], s=>s.tx.mempoolconflicts=[other], s=>s.tx.alternate_wtxids=[other],
    s=>s.changed={...s.tx,confirmations:1}, s=>s.changed={...s.tx,hex:'01'},
  ]);
});

test('reannounce verifies native witnesses, previous wallet outputs and exact mempool bytes',async ()=>{
  await refusal([
    s=>s.tx.decoded.vin[0].txinwitness=['00','01'], s=>s.tx.decoded.vin[0].scriptSig.hex='01',
    s=>s.tx.decoded.vout[0].scriptPubKey.hex='0014'+'12'.repeat(20), s=>s.tx.decoded.vout[1].ischange=false,
    s=>s.prev.decoded.vout[0].scriptPubKey.hex='5220'+other, s=>s.prev.confirmations=0,
    s=>s.prev.details=[], s=>s.prev.details[0].amount=49, s=>s.tx.decoded.vout[1].value=43,
    s=>s.entry=null, s=>s.entry.wtxid=other, s=>s.entry.vsize++, s=>s.entry.fees.base=1,
    s=>s.raw=raw+'00', s=>s.tx.hex=s.raw=raw+'00',
  ]);
});

test('reannounce CLI rejects duplicate confirmation and never prints caller inputs',()=>{
  const path = fileURLToPath(new URL('../core/reannounce.mjs',import.meta.url));
  const marker = 'test_marker_never_echo';
  const child = spawnSync(process.execPath,[path,'--confirm','--confirm',marker,txid],{encoding:'utf8'});
  assert.equal(child.status,1);
  assert.equal(child.stdout,'');
  assert.ok(!child.stderr.includes(marker) && !child.stderr.includes(txid));
});
