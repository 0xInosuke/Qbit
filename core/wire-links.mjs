// Fixed-purpose lab transport for Core's native peer protocol. Only the local
// node may initiate via 4712, only the remote peer service at 4711 is reached.
// The RPC port is never a parameter. Run in a dedicated, isolated VM.
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { constants, openSync, readFileSync, closeSync, fstatSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';
import { loadLink } from '../link.mjs';

const LOCAL = '127.0.0.1', WIRE = 4711, EDGE = 4712, CHANNEL = 4720;
const PROTOCOL = 'qbit-regtest-wire/1';

function credentials(dir, link) {
  function read(file) {
    const fd = openSync(join(dir,file),constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat=fstatSync(fd);
      if (!stat.isFile() || stat.size>65536 || (file === 'self.key' && stat.mode & 0o077)) throw new Error('Unsafe identity file');
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }
  const paired = Object.hasOwn(JSON.parse(read('link.json')),'remote');
  function leaf(file,host) {
    const cert=new X509Certificate(read(file));
    if (cert.ca || cert.checkIP(host)!==host || !cert.verify(cert.publicKey) ||
        Date.now()<cert.validFromDate || Date.now()>=cert.validToDate) throw new Error('Invalid identity');
    return cert;
  }
  const peers=new Map(link.remotes.map((host,index)=>
    [host,leaf(paired?'peer.crt':'peer-'+index+'.crt',host)]));
  const config={key:read('self.key'),cert:leaf('self.crt',link.host).toString(),
    minVersion:'TLSv1.3',maxVersion:'TLSv1.3',rejectUnauthorized:true,ALPNProtocols:[PROTOCOL]};
  return {config,peers};
}

export async function startWireLink(dir, hub) {
  const link=loadLink(dir);
  const inbound=link.host === hub;
  if (!inbound && !link.remotes.includes(hub)) throw new Error('Hub is outside pinned links');
  const {config,peers}=credentials(dir,link);
  const sockets=new Set(), active=new Map();
  const stats={established:0,closed:0,rejected:0};
  function track(socket) {
    sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>sockets.delete(socket));
    return socket;
  }
  function authenticated(stream,host) {
    return stream.authorized && stream.alpnProtocol === PROTOCOL &&
      stream.localAddress === link.host && stream.remoteAddress === host &&
      peers.get(host)?.raw.equals(stream.getPeerCertificate()?.raw ?? Buffer.alloc(0));
  }
  function bridge(channel,local,host) {
    if (local.destroyed || channel.destroyed || active.has(host) || !authenticated(channel,host)) {
      ++stats.rejected;
      channel.destroy();
      local.destroy();
      return;
    }
    active.set(host,channel);
    ++stats.established;
    channel.setTimeout(0);
    channel.once('close',()=>{
      active.delete(host);
      ++stats.closed;
      local.destroy();
    });
    local.once('close',()=>channel.destroy());
    channel.pipe(local);
    local.pipe(channel);
  }
  function accept(channel) {
    const from=channel.remoteAddress;
    if (!authenticated(channel,from) || active.has(from)) {
      ++stats.rejected;
      channel.destroy();
      return;
    }
    const local=track(net.connect({host:LOCAL,port:WIRE,family:4}));
    bridge(channel,local,from);
  }
  function dial(local) {
    if (local.localAddress!==LOCAL || local.remoteAddress!==LOCAL || active.has(hub)) {
      ++stats.rejected;
      local.destroy();
      return;
    }
    const pin=peers.get(hub);
    const channel=track(tls.connect({...config,host:hub,port:CHANNEL,localAddress:link.host,
      family:4,ca:pin.toString(),checkServerIdentity(ip,cert){
        if (ip!==hub || !pin.raw.equals(cert.raw)) return new Error('Hub pin mismatch');
      }}));
    channel.setTimeout(10_000,()=>channel.destroy());
    channel.once('close',()=>local.destroy());
    local.once('close',()=>channel.destroy());
    channel.once('secureConnect',()=>bridge(channel,local,hub));
  }
  const server=inbound ? tls.createServer({...config,requestCert:true,handshakeTimeout:10_000,
    ca:[...peers.values()].map(c=>c.toString())},accept) : net.createServer({pauseOnConnect:true},dial);
  server.maxConnections=10;
  server.prependListener('connection',track);
  if (inbound) server.on('tlsClientError',()=>{ ++stats.rejected; });
  server.listen({host:inbound ? link.host : LOCAL,port:inbound ? CHANNEL : EDGE,exclusive:true});
  await once(server,'listening');
  return {
    snapshot:()=>({...stats,active:[...active.keys()].sort()}),
    close:()=>new Promise(resolve=>{
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    }),
  };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 4) throw new Error();
    const wire=await startWireLink(process.argv[2],process.argv[3]);
    const close=()=>wire.close().catch(()=>{process.exitCode=1;});
    process.once('SIGINT',close);
    process.once('SIGTERM',close);
    console.log('Ready for isolated Qbit wire connections.');
  } catch {
    console.error('Check pinned links, bind addresses and local ports. Usage: node core/wire-links.mjs LINK_DIR HUB_PRIVATE_IP');
    process.exitCode=1;
  }
}
