// A forced exit can leave a stale RPC cookie in the disposable data directory.
// Only retire it after the test child exits and its file identity still matches.
import assert from 'node:assert/strict';
import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function identity({ dev, ino, mode, uid, gid }) {
  return { dev, ino, mode, uid, gid };
}

function directories(dir, chain) {
  // Walk from the filesystem root so a symlink above the lab cannot redirect
  // the cookie lookup. Ignore directory timestamps as the child can write files.
  const paths = [];
  for (let path = chain; path !== dirname(path); path = dirname(path)) paths.push(path);
  return paths.reverse().map(path => {
    const entry = stat(path);
    assert.ok(entry?.isDirectory());
    if (path === dir || path === chain) {
      assert.ok(entry.uid === BigInt(process.getuid()) && !(entry.mode & 0o022n));
    }
    return identity(entry);
  });
}

function privateFile(entry) {
  assert.ok(entry?.isFile() && entry.nlink === 1n && !(entry.mode & 0o077n));
  assert.ok(entry.uid === BigInt(process.getuid()));
  return { ...identity(entry), ctimeNs: entry.ctimeNs, size: entry.size };
}

export async function interruptForRecovery(node, dir) {
  assert.ok(resolve(dir) === dir && dir !== dirname(dir));
  const chain = join(dir, 'regtest');
  const cookie = join(chain, '.cookie');
  const dump = join(chain, 'mempool.dat');
  const parents = directories(dir, chain);
  const original = privateFile(stat(cookie));
  assert.equal(stat(dump), undefined);
  await node.killForTest();

  assert.deepEqual(directories(dir, chain), parents);
  assert.equal(stat(dump), undefined);
  const stale = stat(cookie);
  if (!stale) return;
  assert.deepEqual(privateFile(stale), original);
  unlinkSync(cookie);
}
