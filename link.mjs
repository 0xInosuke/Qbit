// Optional private devnet transport. TLS credentials are unrelated to wallet keys.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

export function privateIP(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function endpoint(pem, ip) {
  const cert = new X509Certificate(pem);
  if (cert.checkIP(ip) !== ip || cert.ca || cert.subject !== cert.issuer ||
      !cert.verify(cert.publicKey) || Date.now() < cert.validFromDate || Date.now() >= cert.validToDate) {
    throw new Error('证书必须为有效的自签终端证书，且 IP 与配置一致');
  }
  return cert;
}

function matches(pinned, raw) {
  return !!pinned && Buffer.isBuffer(raw) && pinned.raw.equals(raw);
}

// A client trusts only the selected peer, even when the server accepts several.
// The caller controls only the TCP port, local request path and cancellation.
function route(tls, host, remote, peer) {
  return Object.freeze({
    host, remote,
    get({ port, path, signal }, callback) {
      if (!['number', 'string'].includes(typeof port) || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 ||
          typeof path !== 'string' || !/^\/(?!\/)[^\s\\]*$/.test(path)) {
        throw new Error('请指定有效端口和本地路径');
      }
      return https.get({
        ...tls, ca: peer.toString(), port: Number(port), path, signal, host: remote, localAddress: host,
        agent: false, family: 4, headers: { Host: remote + ':' + port },
        checkServerIdentity(address, cert) {
          if (address !== remote || !matches(peer, cert?.raw)) return new Error('对端证书不匹配');
        },
      }, callback);
    },
  });
}

export function loadLink(directory) {
  function read(name) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 65536) throw new Error('无效的链路配置文件');
    if (name === 'self.key' && (stat.mode & 0o077)) throw new Error('请将 self.key 权限设为 600');
    return readFileSync(path);
  }
  const config = JSON.parse(read('link.json'));
  const { host } = config ?? {};
  const legacy = Object.hasOwn(config ?? {}, 'remote');
  const addresses = legacy ? [config.remote] : config?.peers;
  if (!privateIP(host) || Object.keys(config).length !== 2 || !Array.isArray(addresses) ||
      addresses.length < 1 || addresses.length > 4 || !addresses.every(privateIP) ||
      new Set([host, ...addresses]).size !== addresses.length + 1) {
    throw new Error('请配置本机和 1 至 4 个对端，地址须为互不重复的 RFC 1918 私网 IPv4');
  }
  const remotes = Object.freeze(addresses);
  const self = endpoint(read('self.crt'), host);
  const key = read('self.key');
  if (!self.checkPrivateKey(createPrivateKey(key))) throw new Error('本机密钥与证书不匹配');

  // Re-encode just the pinned leaves. Appended certificates must not extend trust.
  const tls = {
    key, cert: self.toString(), rejectUnauthorized: true,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
  };
  const peers = new Map();
  const routes = new Map();
  const keys = [self.publicKey];
  for (const [index, ip] of remotes.entries()) {
    const peer = endpoint(read(legacy ? 'peer.crt' : 'peer-' + index + '.crt'), ip);
    if (keys.some(k => k.equals(peer.publicKey))) throw new Error('各节点须使用独立的密钥');
    keys.push(peer.publicKey);
    peers.set(ip, peer);
    routes.set(ip, route(tls, host, ip, peer));
  }

  function allowed(socket) {
    return socket.authorized && socket.localAddress === host &&
      matches(peers.get(socket.remoteAddress), socket.getPeerCertificate()?.raw);
  }
  const remote = remotes.length === 1 ? remotes[0] : undefined;
  return Object.freeze({
    host, remote, remotes,
    forPeer(ip) {
      const target = routes.get(ip);
      if (!target) throw new Error('对端不在预设的私网节点列表中');
      return target;
    },
    get(options, callback) {
      if (!remote) throw new Error('多个对端时请明确指定目标节点');
      return routes.get(remote).get(options, callback);
    },
    createServer(handler) {
      const ca = Array.from(peers.values(), cert => cert.toString());
      const server = https.createServer({ ...tls, ca, requestCert: true }, (req, res) => {
        if (!allowed(req.socket)) return req.socket.destroy();
        handler(req, res);
      });
      server.prependListener('secureConnection', socket => {
        if (!allowed(socket)) socket.destroy();
      });
      return server;
    },
  });
}
