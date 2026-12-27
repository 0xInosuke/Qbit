// Exercise the actual loopback HTTP listener with a deterministic, read-only RPC.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { request } from 'node:http';
import test from 'node:test';
import { options, startExplorer } from '../native/server.mjs';

const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const address = 'qbcrt1z'+'a'.repeat(58);
const txid = n=>(2000+n).toString(16).padStart(64,'0');
const hash = n=>n===0?genesis:(1000+n).toString(16).padStart(64,'0');
const hidden = 'fixture-private-error-and-script';

async function fixture(t) {
  const state = {height:13,calls:[],offline:false};
  async function rpc(method,...params) {
    state.calls.push(method);
    if (state.offline) throw new Error(hidden);
    const {height} = state;
    switch (method) {
      case 'getblockchaininfo':
        await state.gate;
        return {chain:'regtest',pruned:false,initialblockdownload:false,blocks:height,bestblockhash:hash(height)};
      case 'getnetworkinfo': return {version:320100,connections:0};
      case 'getpeerinfo': return [];
      case 'help': assert.deepEqual(params,['getnewqbitaddress']); return 'getnewqbitaddress "label"';
      case 'getblockhash': return hash(params[0]);
      case 'getmempoolinfo': return {loaded:true};
      case 'getrawmempool':
        assert.deepEqual(params,[false,true]);
        return {txids:[],mempool_sequence:1};
      case 'getblock': {
        const h = params[0]===genesis ? 0 : Number.parseInt(params[0],16)-1000;
        assert.deepEqual(params,[hash(h),2]);
        return {height:h,hash:hash(h),previousblockhash:h?hash(h-1):undefined,confirmations:height-h+1,
          time:1231006505+h*600,size:250,weight:1000,nTx:1,
          tx:[{txid:txid(h),hex:hidden,vin:[{coinbase:hidden}],
            vout:[{n:0,value:50,scriptPubKey:{address,hex:hidden}}]}]};
      }
      default: throw new Error('Unexpected RPC');
    }
  }
  const app = await startExplorer({rpc,port:0});
  t.after(()=>app.close());
  assert.match(app.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  const port = Number(new URL(app.url).port);
  // Keep raw request targets intact so normalization cannot hide a rejected path.
  const send = (path,headers={},method='GET')=>new Promise((resolve,reject)=>{
    const req = request({hostname:'127.0.0.1',port,method,path,headers,agent:false,
      signal:AbortSignal.timeout(5000)},res=>{
      const chunks = [];
      res.on('error',reject);
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);
    req.end();
  });
  async function view(path='/api',headers) {
    const response = await send(path,headers);
    assert.equal(response.status,200,path);
    assert.match(response.headers['content-type'],/^application\/json/);
    assert.ok(!response.body.includes(hidden));
    return JSON.parse(response.body);
  }
  return {state,send,view,port,app};
}

test('native explorer keeps only the four public assets available offline and protects response headers',async t=>{
  const {state,send} = await fixture(t);
  state.offline = true;
  for (const [path,mime] of [['/','text/html'],['/style.css','text/css'],['/app.js','text/javascript'],
    ['/favicon.svg','image/svg+xml']]) {
    const {status,headers,body} = await send(path);
    assert.equal(status,200);
    assert.ok(headers['content-type'].startsWith(mime+';'));
    assert.ok(body.length>0);
    assert.equal(headers['cache-control'],'no-store');
    assert.equal(headers['x-frame-options'],'DENY');
    assert.equal(headers['x-content-type-options'],'nosniff');
    assert.equal(headers['cross-origin-resource-policy'],'same-origin');
    assert.equal(headers['referrer-policy'],'no-referrer');
    assert.equal(headers['access-control-allow-origin'],undefined);
    assert.match(headers['content-security-policy'],/default-src 'none'/);
    assert.match(headers['content-security-policy'],/connect-src 'self'/);
  }
  for (const path of ['/index.html','/app.js?x=1','/../server.mjs','/%2e%2e/rpc.mjs','/regtest/.cookie',
    '/api/','/api/mining','/wallet','/rpc','//api']) {
    assert.equal((await send(path)).status,404,path);
  }
  assert.deepEqual(state.calls,[]);
  const offline = await send('/api');
  assert.equal(offline.status,503);
  assert.deepEqual(JSON.parse(offline.body),{error:'No complete snapshot is available'});
});

test('native explorer rejects foreign Host, Origin, fetch context and non-GET methods before reading Core',async t=>{
  const {send,view,state,app} = await fixture(t);
  for (const headers of [{Host:'example.invalid'},{Host:'localhost'},{Host:'127.0.0.1'},
    {Origin:'null'},{Origin:'https://example.invalid'},{Origin:app.url+'/'},
    {'Sec-Fetch-Site':'cross-site'},{'Sec-Fetch-Site':'same-site'}]) {
    assert.equal((await send('/api',headers)).status,403);
    assert.equal((await send('/',headers)).status,403);
  }
  const local = new URL(app.url).host;
  for (const headers of [['Host',local,'Host','example.invalid'],['Host',local,'Origin',app.url,'Origin',app.url]]) {
    assert.equal((await send('/api',headers)).status,403);
  }
  for (const method of ['POST','PATCH','DELETE','PUT','OPTIONS','HEAD']) {
    assert.equal((await send('/api',{},method)).status,405,method);
  }
  assert.deepEqual(state.calls,[]);
  assert.equal((await view('/api',{Origin:app.url,'Sec-Fetch-Site':'same-origin'})).type,'overview');
  assert.equal((await send('/',{'Sec-Fetch-Site':'none'})).status,200);
});

test('native explorer rejects unknown, conflicting, repeated and malformed queries without refreshing',async t=>{
  const {send,state} = await fixture(t);
  for (const query of ['q=','q=%20','q=hello%00','q=hello%0D%0A','q=%7F','q='+'a'.repeat(129),
    'page=1','list=foo','list=blocks&page=0','list=transactions&page=01','q=2&page=-1',
    'q=2&page=10000000','q=1&page=2.0','q=1&page=1&page=2','list=blocks&q=4','list=blocks&list=blocks',
    'q=1&q=2','%71=2&q=3','q=1#fragment','q=1&rpc=stop','__proto__=1','method=getnetworkinfo',
    'q='+'%F0%9F%94%8D'.repeat(55),'q=%ZZ','q=%C0%AF']) {
    const res = await send('/api?'+query);
    assert.equal(res.status,400,query);
    assert.deepEqual(JSON.parse(res.body),{error:'Invalid explorer query'});
  }
  assert.deepEqual(state.calls,[]);
});

test('native explorer queries blocks, transaction IDs and addresses and paginates public views',async t=>{
  const {view,state} = await fixture(t);
  const overview = await view();
  assert.equal(overview.info.height,13);
  assert.equal(overview.blocks.length,6);
  for (const list of ['blocks','transactions']) {
    const first = await view('/api?list='+list);
    const last = await view('/api?list='+list+'&page=2');
    assert.deepEqual([first.page,first.total,first.pages,last.page,last.rows.length],[1,14,2,2,2]);
    assert.deepEqual([...first.rows,...last.rows].map(row=>row.height),Array.from({length:14},(_,i)=>13-i));
  }
  assert.equal((await view('/api?q=13')).item.hash,hash(13));
  assert.equal((await view('/api?q='+hash(4))).item.height,4);
  assert.equal((await view('/api?q='+txid(8))).item.height,8);
  const account = await view('/api?q='+address+'&page=2');
  assert.equal(account.type,'address');
  assert.deepEqual(account.transactions.map(row=>row.height),[1]);
  assert.equal((await view('/api?q=stop')).type,'missing');
  assert.equal(state.calls.filter(m=>m==='getblock').length,14);
  assert.ok(!state.calls.includes('stop'));
});

test('native explorer publishes a complete snapshot, preserves stale results and recovers after an outage',async t=>{
  const {view,state} = await fixture(t);
  const initial = await view();
  state.offline = true;
  state.height++;
  for (const path of ['/api','/api?q=14','/api?list=blocks']) {
    const stale = await view(path);
    assert.deepEqual(stale.info,{...initial.info,stale:true});
    if (path==='/api?q=14') assert.equal(stale.type,'missing');
  }
  state.offline = false;
  const fresh = await view('/api?q=14');
  assert.equal(fresh.info.stale,false);
  assert.equal(fresh.info.height,14);
  assert.equal(fresh.item.hash,hash(14));
});

test('overlapping native explorer views share one refresh and shutdown is idempotent',async t=>{
  const {state,view,app,port} = await fixture(t);
  const gate = Promise.withResolvers();
  state.gate = gate.promise;
  // Hold the first read until both HTTP requests enter the server handler.
  const starts = channel('http.server.request.start');
  let admitted = 0;
  const observe = ({request})=>{
    if (request.socket.localPort===port && ++admitted===2) setImmediate(gate.resolve);
  };
  starts.subscribe(observe);
  try {
    const [a,b] = await Promise.all([view(),view('/api?q=2')]);
    assert.deepEqual(a.info,b.info);
    assert.equal(b.type,'block');
    assert.equal(state.calls.filter(m=>m==='getblockchaininfo').length,2);
    assert.equal(state.calls.filter(m=>m==='getnetworkinfo').length,1);
  } finally {
    starts.unsubscribe(observe);
    gate.resolve();
  }
  assert.equal(app.close(),app.close());
});

test('native explorer parses separate read and disposable demo options and refuses ambiguous ports',async()=>{
  const normal = ['--datadir','/data','--rpcport','18443'];
  assert.deepEqual(options(normal),{datadir:'/data',rpcport:18443,port:4848});
  assert.deepEqual(options([...normal,'--port=6010']),{datadir:'/data',rpcport:18443,port:6010});
  const demo = ['--binary','bin/qbitd-lab'];
  assert.deepEqual(options(demo,true),{binary:'bin/qbitd-lab',port:4848,seconds:15});
  assert.deepEqual(options([...demo,'--seconds=3','--port=65535'],true),
    {binary:'bin/qbitd-lab',seconds:3,port:65535});
  for (const args of [[],demo,['--datadir','/data'],['--rpcport','18443'],[...normal,'--port','18443'],
    [...normal,'--rpcport=18443'],[...normal,'--host=127.0.0.1'],[...normal,'--seconds=15'],[...normal,'extra']]) {
    assert.throws(()=>options(args));
  }
  for (const port of ['0','01','65536','1.1','bad']) {
    assert.throws(()=>options([...normal,'--port='+port]));
    await assert.rejects(startExplorer({rpc:async()=>{},port}));
  }
  for (const args of [normal,[],[...demo,'--seconds=2'],[...demo,'--seconds=3601'],[...demo,'--binary=x']])
    assert.throws(()=>options(args,true));
});
