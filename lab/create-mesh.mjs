// Offline test-network provisioning. Distribute each host's own folder only.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { privateIP } from '../link.mjs';

export function createMesh(directory, hosts) {
  if (typeof directory !== 'string' || !directory || !Array.isArray(hosts) ||
      hosts.length < 2 || hosts.length > 5 || !hosts.every(privateIP) ||
      new Set(hosts).size !== hosts.length) {
    throw new Error('Usage: node lab/create-mesh.mjs <new-directory> <2 to 5 distinct RFC 1918 private IPv4 addresses>');
  }
  const root = resolve(directory);
  const nodes = hosts.map((host, i) => {
    const name = 'ABCDE'[i];
    return { name, host, dir:join(root, name) };
  });
  // Never reuse a previous configuration. Only clean up a directory that this
  // call created exclusively, and never print private key material.
  mkdirSync(root, { mode:0o700 });
  try {
    for (const { name, host, dir } of nodes) {
      mkdirSync(dir, { mode:0o700 });
      execFileSync('openssl', [
        'req', '-new', '-x509', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-sha256', '-days', '7', '-subj', '/CN=Qbit private lab ' + name,
        '-addext', 'subjectAltName=IP:' + host,
        '-addext', 'basicConstraints=critical,CA:FALSE',
        '-addext', 'keyUsage=critical,digitalSignature',
        '-addext', 'extendedKeyUsage=serverAuth,clientAuth',
        '-keyout', 'self.key', '-out', 'self.crt',
      ], { cwd:dir, timeout:15000, stdio:'ignore' });
      chmodSync(join(dir,'self.key'), 0o600);
    }
    for (const { host, dir } of nodes) {
      const others = nodes.filter(node => node.host !== host);
      const peers = others.map((peer, i) => {
        copyFileSync(join(peer.dir, 'self.crt'), join(dir, 'peer-' + i + '.crt'));
        return peer.host;
      });
      writeFileSync(join(dir, 'link.json'), JSON.stringify({host, peers}) + '\n', { flag:'wx', mode:0o600 });
    }
  } catch (error) {
    rmSync(root, { recursive:true, force:true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    createMesh(process.argv[2], process.argv.slice(3));
  } catch (error) {
    console.error('Could not create the private network configuration.', error.message);
    process.exitCode = 1;
  }
}
