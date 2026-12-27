import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { interruptForRecovery } from '../lab/start-recovery.mjs';
import { interruptForRecovery as guestInterrupt } from '../lab/interrupt-recovery.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-interrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const regtest = join(dir, 'regtest');
  mkdirSync(regtest, { mode: 0o700 });
  const cookie = join(regtest, '.cookie');
  writeFileSync(cookie, 'fixture', { mode: 0o600 });
  return { dir, cookie, dump: join(regtest, 'mempool.dat'), other: join(dir, 'other') };
}

test('the offline launcher and the isolated guest share the same interruption guard', () => {
  assert.equal(interruptForRecovery, guestInterrupt);
});

test('retire only the unchanged file after the interrupt resolves', async t => {
  const { dir, cookie } = fixture(t);
  let stops = 0;
  await interruptForRecovery({
    async killForTest() {
      stops++;
      await Promise.resolve();
      assert.equal(readFileSync(cookie, 'utf8'), 'fixture');
    },
  }, dir);
  assert.equal(stops, 1);
  assert.equal(existsSync(cookie), false);
});

test('a stopped daemon may already have removed its own cookie', async t => {
  const { dir, cookie } = fixture(t);
  await interruptForRecovery({ killForTest: async () => unlinkSync(cookie) }, dir);
  assert.equal(existsSync(cookie), false);
});

for (const [condition, prepare] of [
  ['missing cookie', ({ cookie }) => unlinkSync(cookie)],
  ['symlinked cookie', ({ cookie, other }) => {
    renameSync(cookie, other);
    symlinkSync(other, cookie);
  }],
  ['hard-linked cookie', ({ cookie, other }) => linkSync(cookie, other)],
  ['group-readable cookie', ({ cookie }) => chmodSync(cookie, 0o640)],
  ['world-readable cookie', ({ cookie }) => chmodSync(cookie, 0o604)],
  ['group-writable data directory', ({ dir }) => chmodSync(dir, 0o770)],
  ['world-writable chain directory', ({ dir }) => chmodSync(join(dir, 'regtest'), 0o707)],
  ['symlinked chain directory', ({ dir, other }) => {
    const chain = join(dir, 'regtest');
    renameSync(chain, other);
    symlinkSync(other, chain);
  }],
  ['dangling pool dump link', ({ dump, other }) => symlinkSync(other, dump)],
  ['existing pool dump', ({ dump }) => writeFileSync(dump, 'fixture')],
]) {
  test('skip the interrupt when preflight detects ' + condition, async t => {
    const files = fixture(t);
    prepare(files);
    const snapshot = () => lstatSync(files.cookie, { throwIfNoEntry: false, bigint: true });
    const before = snapshot();
    let stopped = false;
    await assert.rejects(interruptForRecovery({ killForTest: async () => { stopped = true; } }, files.dir));
    assert.equal(stopped, false);
    assert.deepEqual(snapshot(), before);
  });
}

test('a pool dump created during shutdown invalidates the recovery trial', async t => {
  const { dir, dump, cookie } = fixture(t);
  await assert.rejects(interruptForRecovery({ killForTest: async () => writeFileSync(dump, 'fixture') }, dir));
  assert.equal(readFileSync(dump, 'utf8'), 'fixture');
  assert.equal(readFileSync(cookie, 'utf8'), 'fixture');
});

for (const [condition, change] of [
  ['changed directory permissions', ({ dir }) => chmodSync(dir, 0o750)],
  ['changed cookie permissions', ({ cookie }) => chmodSync(cookie, 0o640)],
  ['a hard link to the cookie', ({ cookie, other }) => linkSync(cookie, other)],
  ['a symlink to the original cookie', ({ cookie, other }) => {
    renameSync(cookie, other);
    symlinkSync(other, cookie);
  }],
  ['a symlink to the original regtest directory', ({ dir, other }) => {
    const chain = join(dir, 'regtest');
    renameSync(chain, other);
    symlinkSync(other, chain);
  }],
  ['a dangling pool dump link', ({ dump, other }) => symlinkSync(other, dump)],
]) {
  test('keep the cookie when shutdown leaves ' + condition, async t => {
    const files = fixture(t);
    await assert.rejects(guestInterrupt({ killForTest: async () => change(files) }, files.dir));
    assert.equal(readFileSync(files.cookie, 'utf8'), 'fixture');
  });
}

test('a swapped ancestor is rejected even when both data directories keep their identities', async t => {
  const { dir, other } = fixture(t);
  const parent = join(dir, 'parent');
  const data = join(parent, 'node');
  mkdirSync(data, { mode: 0o700, recursive: true });
  renameSync(join(dir, 'regtest'), join(data, 'regtest'));
  await assert.rejects(guestInterrupt({
    async killForTest() {
      renameSync(parent, other);
      mkdirSync(parent, { mode: 0o700 });
      renameSync(join(other, 'node'), data);
    },
  }, data));
  assert.equal(readFileSync(join(data, 'regtest', '.cookie'), 'utf8'), 'fixture');
});

test('a new regtest directory cannot stand in for a daemon that removed its cookie', async t => {
  const { dir, other } = fixture(t);
  const chain = join(dir, 'regtest');
  await assert.rejects(interruptForRecovery({
    async killForTest() {
      renameSync(chain, other);
      mkdirSync(chain, { mode: 0o700 });
    },
  }, dir));
  assert.equal(readFileSync(join(other, '.cookie'), 'utf8'), 'fixture');
});

test('a replacement cookie stays untouched even when its permissions match', async t => {
  const { dir, cookie, other } = fixture(t);
  writeFileSync(other, 'another', { mode: 0o600 });
  await assert.rejects(interruptForRecovery({ killForTest: async () => renameSync(other, cookie) }, dir));
  assert.equal(readFileSync(cookie, 'utf8'), 'another');
});

test('rewriting the same inode invalidates its pre-interrupt snapshot', async t => {
  const { dir, cookie } = fixture(t);
  const inode = lstatSync(cookie).ino;
  await assert.rejects(interruptForRecovery({
    async killForTest() {
      // Allow the filesystem change timestamp to advance before an equal-size rewrite.
      await delay(20);
      writeFileSync(cookie, 'changed');
    },
  }, dir));
  assert.equal(lstatSync(cookie).ino, inode);
  assert.equal(readFileSync(cookie, 'utf8'), 'changed');
});

test('a failed interrupt leaves the original cookie intact', async t => {
  const { dir, cookie } = fixture(t);
  const before = lstatSync(cookie, { bigint: true });
  const node = { killForTest: async () => { throw new Error('simulated interrupt failure'); } };
  await assert.rejects(interruptForRecovery(node, dir));
  assert.deepEqual(lstatSync(cookie, { bigint: true }), before);
  assert.equal(readFileSync(cookie, 'utf8'), 'fixture');
});
