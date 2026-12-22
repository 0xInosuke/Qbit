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
    throw new Error('Expected a valid self-signed end-entity certificate matching the configured IP address');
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
        throw new Error('Specify a valid port and local path');
      }
      return https.get({
        ...tls, ca: peer.toString(), port: Number(port), path, signal, host: remote, localAddress: host,
        agent: false, family: 4, headers: { Host: remote + ':' + port },
        checkServerIdentity(address, cert) {
          if (address !== remote || !matches(peer, cert?.raw)) return new Error('Peer certificate mismatch');
        },
      }, callback);
    },
  });
}

export function loadLink(directory) {
  function read(name) {
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid link configuration file');
    if (name === 'self.key' && (stat.mode & 0o077)) throw new Error('Set permissions on self.key to 600');
    return readFileSync(path);
  }
  const config = JSON.parse(read('link.json'));
  const { host } = config ?? {};
  const legacy = Object.hasOwn(config ?? {}, 'remote');
  const addresses = legacy ? [config.remote] : config?.peers;
  if (!privateIP(host) || Object.keys(config).length !== 2 || !Array.isArray(addresses) ||
      addresses.length < 1 || addresses.length > 4 || !addresses.every(privateIP) ||
      new Set([host, ...addresses]).size !== addresses.length + 1) {
    throw new Error('Assign distinct RFC 1918 private IPv4 addresses to this node and 1 to 4 peers');
  }
  const remotes = Object.freeze(addresses);
  const self = endpoint(read('self.crt'), host);
  const key = read('self.key');
  if (!self.checkPrivateKey(createPrivateKey(key))) throw new Error('Local key does not match the certificate');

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
    if (keys.some(k => k.equals(peer.publicKey))) throw new Error('Each node must use a distinct key');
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
      if (!target) throw new Error('Peer is missing from the configured list of private nodes');
      return target;
    },
    get(options, callback) {
      if (!remote) throw new Error('Specify a target when using multiple peers');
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
