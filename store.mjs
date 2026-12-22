import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chain } from './chain.mjs';

export const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW, O_DIRECTORY } = fs.constants;

function checkSize(size) {
  if (size > MAX_LEDGER_BYTES) throw new Error('Ledger file must not exceed 16 MiB');
}

function checkFile(stat) {
  if (!stat.isFile()) throw new Error('Path must point to a regular file');
}

// Bound reads even if the file grows after fstat. O_NONBLOCK avoids hanging on
// a FIFO. Read from one descriptor so an atomic replacement cannot mix versions.
export function readJsonFile(path, limit) {
  const fd = fs.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    checkFile(stat);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LEDGER_BYTES) {
      throw new Error('Invalid file size limit');
    }
    checkSize(stat.size);
    if (stat.size > limit) throw new Error('File too large');
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw new Error('File size changed during the read');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
  } finally {
    fs.closeSync(fd);
  }
}

export function loadChain(path) {
  return Chain.fromSnapshot(readJsonFile(path, MAX_LEDGER_BYTES));
}

function replaceFile(path, tmp, json) {
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, json, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path);
  } catch (error) {
    // We own tmp only after exclusive creation and before successful rename.
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

// One writer per destination. Only public blocks are serialized, never wallet
// material or derived UTXO indexes. The parent directory must already exist.
export function saveChain(path, chain) {
  if (!(chain instanceof Chain) || !chain.verify()) throw new Error('Ledger verification failed');
  savePublicJson(path, chain.snapshot());
}

export function savePublicJson(path, value) {
  if (path instanceof URL) path = fileURLToPath(path);
  const existing = fs.lstatSync(path, { throwIfNoEntry: false });
  if (existing) checkFile(existing);
  const json = JSON.stringify(value);
  checkSize(Buffer.byteLength(json));

  const dir = dirname(path);
  const tmp = join(dir, '.qbit-' + randomUUID() + '.tmp');
  // Windows does not support opening a directory for fsync through Node.
  const parent = process.platform === 'win32' ? null : fs.openSync(dir, O_RDONLY | O_DIRECTORY);
  try {
    replaceFile(path, tmp, json);
    if (parent !== null) fs.fsyncSync(parent);
  } finally {
    if (parent !== null) fs.closeSync(parent);
  }
}
