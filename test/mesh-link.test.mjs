import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLink } from '../link.mjs';

const generator = fileURLToPath(new URL('../lab/create-mesh.mjs', import.meta.url));
const host = '10.17.17.1', b = '10.17.17.2', c = '10.17.17.3';

function mesh(t, addresses = [host, b, c]) {
  const root = mkdtempSync(join(tmpdir(), 'qbit-mesh-link-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dir = join(root, 'private links');
  execFileSync(process.execPath, [generator, dir, ...addresses], { timeout:15000 });
  return addresses.map((_, i) => join(dir, 'ABCDE'[i]));
}

const cert = dir => new X509Certificate(readFileSync(join(dir, 'self.crt')));

test('mesh clients select one fixed peer and one pinned leaf per request', t => {
  const [aDir, bDir, cDir] = mesh(t);
  // Appended PEM material must not broaden a peer's trust anchors.
  appendFileSync(join(aDir, 'peer-0.crt'), cert(cDir).toString());
  const link = loadLink(aDir);
  assert.equal(link.remote, undefined);
  assert.deepEqual(link.remotes, [b,c]);
  assert.ok(Object.isFrozen(link.remotes));
  assert.throws(() => link.remotes.reverse(), TypeError);
  const capture = t.mock.method(https, 'get', options => options);
  assert.throws(() => link.get({ port:4718, path:'/blocks' }), /multiple peers/);
  for (const ip of [host, '10.17.17.4', 'localhost', null, [b]]) {
    assert.throws(() => link.forPeer(ip), /configured/);
  }
  for (const [ip, address, other] of [[b,bDir,cDir],[c,cDir,bDir]]) {
    const peer = link.forPeer(ip);
    assert.ok(Object.isFrozen(peer));
    assert.equal(peer.host, host);
    assert.equal(peer.remote, ip);
    const fixed = peer.get({port:4718, path:'/blocks', host:'elsewhere', agent:true,
      localAddress:'127.0.0.1', ca:cert(other).toString(), rejectUnauthorized:false});
    assert.equal(fixed.host, ip);
    assert.equal(fixed.localAddress, host);
    assert.equal(fixed.headers.Host, ip + ':4718');
    assert.equal(fixed.agent, false);
    assert.equal(fixed.rejectUnauthorized, true);
    assert.equal(fixed.minVersion, 'TLSv1.3');
    assert.equal(fixed.maxVersion, 'TLSv1.3');
    assert.equal(fixed.ca, cert(address).toString());
    assert.equal(fixed.checkServerIdentity(ip, cert(address)), undefined);
    assert.ok(fixed.checkServerIdentity(ip, cert(other)) instanceof Error);
    assert.ok(fixed.checkServerIdentity(host, cert(address)) instanceof Error);
  }
  assert.equal(capture.mock.callCount(), 2);
});

test('mesh server accepts each authorized address only with its exact certificate', t => {
  const [aDir, bDir, cDir] = mesh(t);
  let handled = 0;
  const server = loadLink(aDir).createServer(() => handled++);
  assert.equal(server.requestCert, true);
  assert.equal(server.rejectUnauthorized, true);
  function tryRequest(ip, dir, overrides = {}) {
    let rejected = false;
    const socket = {
      authorized:true, localAddress:host, remoteAddress:ip,
      getPeerCertificate: () => cert(dir), destroy() { rejected = true; }, ...overrides,
    };
    server.emit('request', {socket}, {});
    return !rejected;
  }
  assert.ok(tryRequest(b, bDir));
  assert.ok(tryRequest(c, cDir));
  assert.ok(!tryRequest(b, cDir));
  assert.ok(!tryRequest(c, bDir));
  assert.ok(!tryRequest(host, aDir));
  assert.ok(!tryRequest('10.17.17.4', bDir));
  assert.ok(!tryRequest(b, bDir, {authorized:false}));
  assert.ok(!tryRequest(c, cDir, {localAddress:b}));
  assert.equal(handled, 2);
});

test('mesh loader rejects duplicate, self, public, excessive or ambiguous peer lists and reordered pins', t => {
  const [aDir] = mesh(t);
  const path = join(aDir, 'link.json');
  for (const peers of [[], [host,b], [b,b], [b,'127.0.0.1'], [b,'8.8.8.8'],
    [b,c,'10.17.17.4','10.17.17.5','10.17.17.6'], null, b, [[b]], [c,{}]]) {
    writeFileSync(path, JSON.stringify({host,peers}));
    assert.throws(() => loadLink(aDir), /RFC 1918/);
  }
  for (const extra of [{remote:b}, {other:c}]) {
    writeFileSync(path, JSON.stringify({host,peers:[b,c],...extra}));
    assert.throws(() => loadLink(aDir), /RFC 1918/);
  }
  writeFileSync(path, JSON.stringify({host,peers:[c,b]}));
  assert.throws(() => loadLink(aDir), /certificate/);
  writeFileSync(path, JSON.stringify({host,peers:[b,c]}));
  copyFileSync(join(aDir, 'peer-0.crt'), join(aDir, 'peer-1.crt'));
  assert.throws(() => loadLink(aDir), /certificate/);
});

test('mesh loader requires independent endpoint keys even across certificates with distinct IPs', t => {
  const [aDir, bDir] = mesh(t);
  for (const dir of [aDir, bDir]) {
    execFileSync('openssl', ['req','-new','-x509','-days','1','-subj','/CN=Qbit test C',
      '-addext','subjectAltName=IP:' + c, '-addext','basicConstraints=critical,CA:FALSE',
      '-key', join(dir, 'self.key'), '-out', join(aDir,'peer-1.crt')], { timeout:10000 });
    assert.throws(() => loadLink(aDir), /distinct key/);
  }
});

test('indexed single-peer layouts retain the direct getter and five-node layouts support four targets', t => {
  const [aDir] = mesh(t, [host,b]);
  const link = loadLink(aDir);
  assert.deepEqual(link.remotes, [b]);
  assert.equal(link.remote, b);
  t.mock.method(https, 'get', options => options);
  assert.equal(link.get({port:4718,path:'/status'}).host, b);
  const ips = [host,b,c,'10.17.17.4','10.17.17.5'];
  for (const [i,dir] of mesh(t, ips).entries()) {
    const node = loadLink(dir);
    assert.deepEqual(node.remotes, ips.filter(ip => ip !== ips[i]));
    for (const ip of node.remotes) assert.equal(node.forPeer(ip).remote, ip);
  }
});
