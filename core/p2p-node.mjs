// Run only the dedicated loopback wire build in a disposable regtest directory.
// Public snapshots never include RPC credentials, raw messages or wallet secrets.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { debuglog } from 'node:util';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const HOST = '127.0.0.1';

export async function waitFor(label, probe, timeoutMs = 90_000) {
  const stop = performance.now() + timeoutMs;
  do {
    const observation = await probe();
    if (observation) return observation;
    await delay(200);
  } while (performance.now() < stop);
  throw new Error('Timed out waiting for ' + label);
}

export async function freePort(exclude = []) {
  for (let i = 0; i < 16; ++i) {
    const server = createServer();
    server.listen({host:HOST,port:0,exclusive:true});
    await once(server,'listening');
    const {port} = server.address();
    await new Promise(done => server.close(done));
    if (!exclude.includes(port)) return port;
  }
  throw new Error('No available loopback port');
}

function localClient(port, file) {
  let id = 0;
  const call = path => async (method,...params) => {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 128 || stat.mode & 0o077) throw new Error('Unsafe RPC cookie');
    const auth = readFileSync(file,'utf8').trim();
    if (!/^__cookie__:[0-9a-f]{64}$/.test(auth)) throw new Error('Invalid RPC cookie');
    const seq = ++id;
    const body = JSON.stringify({jsonrpc:'2.0',id:seq,method,params});
    const reply = await new Promise((accept,reject)=>{
      const fail = err => reject(Object.assign(new Error('Local RPC unavailable'),{code:err?.code}));
      const req = request({
        hostname:HOST,family:4,port,path,auth,agent:false,method:'POST',
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(45_000),
      },async res=>{
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of res) {
            size += chunk.length;
            if (size > 9 * 1024 * 1024) return fail();
            chunks.push(chunk);
          }
          if (!res.complete || res.statusCode !== 200) return fail();
          accept(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { fail(); }
      });
      req.on('error',fail);
      req.end(body);
    });
    if (reply?.jsonrpc !== '2.0' || reply.id !== seq) throw new Error('Unexpected RPC reply');
    if (reply.error) throw Object.assign(new Error('Local RPC refused ' + method),{code:reply.error.code});
    if (!Object.hasOwn(reply,'result')) throw new Error('Missing RPC result');
    return reply.result;
  };
  const rpc = call('/');
  rpc.wallet = name => call('/wallet/'+encodeURIComponent(name));
  return rpc;
}

export async function startP2P(binary, dir, {port, peers=[]}) {
  const ports = [port,...peers];
  if (debuglog('http').enabled || !Array.isArray(peers) || peers.length > 4 ||
      ports.some(p=>!Number.isInteger(p) || p < 1 || p > 65535) ||
      new Set(ports).size !== ports.length) throw new Error('Invalid loopback profile');
  const data = resolve(dir);
  const cookie = join(data,'regtest','.cookie');
  const rpcPort = await freePort(ports);
  const daemon = spawn(resolve(binary),[
    '-regtest','-noconf','-nosettings','-server','-checkblockindex=0','-acceptnonstdtxn=0',
    '-datadir='+data,'-rpcbind='+HOST,'-rpcallowip='+HOST,'-rpcport='+rpcPort,
    '-rpccookiefile='+cookie,'-qbitport='+port,...peers.map(p=>'-qbitpeer='+p),
  ],{
    cwd:data,env:{...process.env,HOME:data,XDG_CONFIG_HOME:data,XDG_DATA_HOME:data},stdio:'ignore',
  });
  const exited = new Promise(done=>daemon.once('close',done));
  const alive = () => daemon.exitCode === null && daemon.signalCode === null;
  const rpc = localClient(rpcPort,cookie);
  async function shutdown() {
    // Signal only the child we own, including on a failed startup.
    if (alive()) daemon.kill('SIGTERM');
    const timeout = setTimeout(()=>daemon.kill('SIGKILL'),30_000);
    try { return await exited; }
    finally { clearTimeout(timeout); }
  }
  try {
    await once(daemon,'spawn');
    const net = await waitFor('loopback P2P startup',async ()=>{
      if (!alive()) throw new Error('P2P daemon exited before readiness');
      try {
        const status = await rpc('getnetworkinfo');
        return status.networkactive && status;
      } catch (err) {
        if ([-28,'ENOENT','ECONNREFUSED'].includes(err.code)) return false;
        throw err;
      }
    });
    const info = await rpc('getblockchaininfo');
    assert.equal(net.version,320100);
    assert.equal(info.chain,'regtest');
    assert.equal(info.pruned,false);
    assert.equal(await rpc('getblockhash',0),GENESIS);
    assert.match(await rpc('help','getnewqbitaddress'),/^getnewqbitaddress\s/);
    return {rpc,shutdown,port:rpcPort,p2pPort:port,version:net.version};
  } catch (error) {
    await shutdown();
    throw error;
  }
}
