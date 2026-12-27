// Linux-only active check of the trusted qbitd-p2p socket boundaries.
// Both IPv4 addresses used in these checks belong to the local loopback range.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { freePort, startP2P, waitFor } from './p2p-node.mjs';

const HOST = '127.0.0.1', ALIAS = '127.0.0.2';
let stage = 'setup';

// The intended listener must exist and present an authentication challenge.
// No real credential, RPC method or wallet data is sent by this probe.
function challenge(port) {
  return new Promise((accept,reject)=>{
    const req = request({
      hostname:HOST,localAddress:HOST,port,family:4,method:'POST',path:'/',agent:false,
      headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(3000),
    },res=>{
      res.once('error',reject);
      res.once('end',()=>accept(res.complete && res.statusCode === 401 && !!res.headers['www-authenticate']));
      res.resume();
    });
    req.once('error',reject);
    req.end('{}');
  });
}

function refused(port, incoming) {
  return new Promise((accept,reject)=>{
    // As a source alias, TCP must connect and then be closed by the daemon
    // before any data. As a destination alias, there must be no listener.
    const socket = createConnection({family:4,port,host:incoming ? HOST : ALIAS,
      localAddress:incoming ? ALIAS : HOST});
    let connected = false;
    const fail = () => { socket.destroy(); reject(new Error('Unexpected socket behavior')); };
    socket.setTimeout(3000,fail);
    socket.once('connect',()=>{
      if (!incoming || socket.localAddress !== ALIAS || socket.remoteAddress !== HOST) return fail();
      connected = true;
    });
    socket.once('data',fail);
    socket.once('end',()=>connected ? accept('closed') : fail());
    socket.once('error',err=>{
      if (incoming && connected && err.code === 'ECONNRESET') return accept('reset');
      if (!incoming && !connected && err.code === 'ECONNREFUSED') return accept('no listener');
      fail();
    });
  });
}

async function exercise(binary,root) {
  const hub = join(root,'hub'), leaf = join(root,'leaf');
  mkdirSync(join(hub,'regtest'),{recursive:true});
  mkdirSync(leaf);
  const rpc = await freePort(), p2p = await freePort([rpc]);
  const other = await freePort([rpc,p2p]);
  // Reading this config would introduce conflicting loopback binds and a
  // missing include. Reading this settings file would fail JSON parsing.
  const files = [
    [join(hub,'bitcoin.conf'),'includeconf=absent.conf\n[regtest]\nbind=127.0.0.2\nrpcbind=127.0.0.2\n'],
    [join(hub,'regtest','settings.json'),'{"networkactive":false,'],
  ];
  for (const [path,value] of files) writeFileSync(path,value,{flag:'wx',mode:0o600});
  stage = 'minimal profile';
  // Deliberately omit -noconf and -nosettings to check the binary itself.
  const child = spawn(binary,['-regtest','-datadir='+hub,'-rpcport='+rpc,'-qbitport='+p2p],
    {cwd:hub,stdio:'ignore',env:{...process.env,HOME:hub,XDG_CONFIG_HOME:hub,XDG_DATA_HOME:hub}});
  const exit = new Promise(done=>child.once('close',done));
  const alive = ()=>child.exitCode === null && child.signalCode === null;
  let peer;
  try {
    await once(child,'spawn');
    await waitFor(stage,async ()=>{
      assert.ok(alive());
      try { return await challenge(rpc); }
      catch (error) { if (error.code === 'ECONNREFUSED') return false; throw error; }
    },30_000);
    stage = 'native handshake';
    peer = await startP2P(binary,leaf,{port:other,peers:[p2p]});
    const linked = async ()=>{
      const rows = await peer.rpc('getpeerinfo');
      return rows.length === 1 && rows[0].version > 0 && rows[0].inbound === false &&
        rows[0].addr === HOST+':'+p2p;
    };
    await waitFor(stage,linked,30_000);
    const sockets = {};
    for (const [name,port] of [['rpc',rpc],['p2p',p2p]]) {
      stage = name + ' alias as source';
      const source = await refused(port,true);
      stage = name + ' alias as destination';
      const destination = await refused(port,false);
      sockets[name] = {source,destination};
    }
    stage = 'post-check controls';
    assert.equal(await challenge(rpc),true);
    assert.equal(await linked(),true);
    assert.equal(await peer.shutdown(),0);
    peer = undefined;
    assert.ok(alive());
    child.kill('SIGTERM');
    const timer = setTimeout(()=>child.kill('SIGKILL'),30_000);
    try { assert.equal(await exit,0); }
    finally { clearTimeout(timer); }
    for (const [path,value] of files) assert.equal(readFileSync(path,'utf8'),value);
    return {result:'pass',completedUTC:new Date().toISOString(),node:process.version,
      daemonSHA256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
      network:'private regtest',processes:2,host:HOST,alias:ALIAS,
      ignoredConfig:true,ignoredSettings:true,filesUnchanged:true,
      controlsBeforeAndAfter:{rpcAuthChallenge:true,nativePeerHandshake:true},
      sockets,cleanShutdown:true};
  } finally {
    if (alive()) child.kill('SIGKILL');
    await exit;
    if (peer) await peer.shutdown();
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.platform !== 'linux') {
    console.error('Usage on Linux: node core/check-loopback.mjs /path/to/qbitd-p2p');
    process.exitCode = 2;
  } else {
    const root = mkdtempSync(join(tmpdir(),'qbit-loopback-'));
    try { console.log(JSON.stringify(await exercise(resolve(process.argv[2]),root),null,2)); }
    catch {
      console.error('Loopback check failed during '+stage);
      process.exitCode = 1;
    } finally { rmSync(root,{recursive:true,force:true}); }
  }
}
