import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLink } from '../link.mjs';

const script = fileURLToPath(new URL('../lab/create-link.sh', import.meta.url));
const host = '10.11.1.10', remote = '172.31.2.20';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function generate(name, a = host, b = remote, fail = false) {
    const target = join(dir, name);
    const result = spawnSync('sh', [script, target, a, b], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes('PRIVATE KEY'));
    if (fail) assert.ok(result.status > 0);
    else assert.equal(result.status, 0, result.stderr);
    return target;
  }
  const pair = generate('A and B');
  return { generate, a: join(pair, 'A'), b: join(pair, 'B') };
}

function der(dir, name) {
  return new X509Certificate(readFileSync(join(dir, name))).raw;
}

test('link generator creates isolated endpoint files, refuses overwrite and non-private targets', t => {
  const { generate, a, b } = fixture(t);
  for (const dir of [a, b]) {
    assert.deepEqual(readdirSync(dir).sort(), ['link.json', 'peer.crt', 'self.crt', 'self.key']);
    assert.equal(statSync(join(dir, 'self.key')).mode & 0o077, 0);
  }
  const first = loadLink(a), second = loadLink(b);
  assert.equal(first.host, host);
  assert.equal(first.remote, remote);
  assert.equal(second.host, remote);
  assert.equal(second.remote, host);
  assert.deepEqual(der(a, 'self.crt'), der(b, 'peer.crt'));
  assert.deepEqual(der(b, 'self.crt'), der(a, 'peer.crt'));
  const prior = readFileSync(join(a, 'self.key'));
  generate('A and B', host, remote, true);
  assert.ok(prior.equals(readFileSync(join(a, 'self.key'))));
  const lan = generate('lan', '192.168.10.11', '172.16.1.11');
  assert.equal(loadLink(join(lan, 'A')).host, '192.168.10.11');
  for (const bad of ['0.0.0.0', '8.8.8.8', '127.0.0.1', '172.15.1.1', '172.32.1.1',
    '192.169.1.1', '10.1.2.256', '10.0.1.01', '10.1.1.1/24', '::1', 'localhost', host]) {
    assert.equal(existsSync(generate('bad', host, bad, true)), false);
    writeFileSync(join(a, 'link.json'), JSON.stringify({ host, remote: bad }));
    assert.throws(() => loadLink(a), /RFC 1918/);
  }
});

test('link loader rejects wrong SAN, mismatched private key and loose file permissions', t => {
  const { a, b } = fixture(t);
  const key = join(a, 'self.key');
  chmodSync(key, 0o644);
  assert.throws(() => loadLink(a), /600/);
  chmodSync(key, 0o600);
  writeFileSync(join(a, 'link.json'), JSON.stringify({ host, remote: '192.168.1.2' }));
  assert.throws(() => loadLink(a), /certificate/);
  writeFileSync(join(a, 'link.json'), JSON.stringify({ host, remote }));
  copyFileSync(join(b, 'self.key'), key);
  assert.throws(() => loadLink(a), /key/);
});

test('inbound application requests require authorized TLS, the exact pinned peer and both IPs', t => {
  const { a, b, generate } = fixture(t);
  const peer = der(b, 'self.crt');
  const other = der(join(generate('untrusted'), 'B'), 'self.crt');
  let handled = 0;
  const server = loadLink(a).createServer(() => handled++);
  assert.ok(server instanceof https.Server);
  assert.equal(server.listening, false);
  assert.equal(server.requestCert, true);
  assert.equal(server.rejectUnauthorized, true);
  function send(changes = {}) {
    let rejected = false;
    const socket = {
      authorized: true, remoteAddress: remote, localAddress: host,
      getPeerCertificate: () => ({ raw: peer }), destroy() { rejected = true; }, ...changes,
    };
    server.emit('request', { socket }, {});
    return rejected;
  }
  assert.equal(send(), false);
  for (const invalid of [{ authorized: false }, { remoteAddress: '10.5.5.5' },
    { localAddress: '10.5.5.5' }, { getPeerCertificate: () => ({}) },
    { getPeerCertificate: () => ({ raw: other }) }]) assert.equal(send(invalid), true);
  assert.equal(handled, 1);
});

test('outbound requests fix route, verify peer identity and never use a supplied agent', t => {
  const { a, b, generate } = fixture(t);
  const link = loadLink(a);
  const peer = der(b, 'self.crt');
  const other = der(join(generate('untrusted'), 'B'), 'self.crt');
  // Inspect the real client options without connecting to an arbitrary LAN address.
  const capture = t.mock.method(https, 'get', options => options);
  const fixed = link.get({ port: 443, path: '/blocks', host: 'elsewhere', localAddress: remote,
    agent: true, rejectUnauthorized: false, socketPath: 'other' });
  assert.equal(fixed.host, remote);
  assert.equal(fixed.localAddress, host);
  assert.equal(fixed.headers.Host, remote + ':443');
  assert.equal(fixed.agent, false);
  assert.equal(fixed.socketPath, undefined);
  assert.equal(fixed.rejectUnauthorized, true);
  assert.equal(fixed.minVersion, 'TLSv1.3');
  assert.equal(fixed.maxVersion, 'TLSv1.3');
  assert.deepEqual(new X509Certificate(fixed.ca).raw, peer);
  assert.equal(fixed.checkServerIdentity(remote, { raw: peer }), undefined);
  assert.ok(fixed.checkServerIdentity(remote, { raw: other }) instanceof Error);
  assert.ok(fixed.checkServerIdentity(host, { raw: peer }) instanceof Error);
  for (const path of ['https://example.com', '//example.com', '/a b', '/x\n']) {
    assert.throws(() => link.get({ port: 443, path }));
  }
  for (const port of [0, -1, 65536, '123:4', [123]]) {
    assert.throws(() => link.get({ port, path: '/status' }));
  }
  assert.equal(capture.mock.callCount(), 1);
});
