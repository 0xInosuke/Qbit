import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chain, UNIT, txid } from '../chain.mjs';
import { createWallet, validAddress } from '../wallet.mjs';

const cli = fileURLToPath(new URL('../offline.mjs', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qbit-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const password = randomBytes(16).toString('hex');
  const incorrect = randomBytes(16).toString('hex');

  function checkOutput(text) {
    // Keep even failing test reports free of credentials.
    assert.ok(!text.includes(password) && !text.includes(incorrect), 'password leaked into output');
    assert.ok(!/BEGIN [A-Z ]*PRIVATE KEY|"privateKey"\s*:|"pass(word|phrase)"\s*:/i.test(text),
      'private material in public output');
  }

  function run(args, { wrongPassword = false, fail = false } = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 15000,
      input: (wrongPassword ? incorrect : password) + '\n',
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    checkOutput(result.stdout);
    checkOutput(result.stderr);
    if (fail) {
      assert.ok(result.status > 0, 'command should have refused the request');
      return;
    }
    assert.equal(result.status, 0, 'offline command failed: ' + args[0]);
    return JSON.parse(result.stdout);
  }

  const wallet = join(dir, 'wallet.json');
  const { address } = run(['create', '--wallet', wallet]);
  assert.ok(validAddress(address));
  const backup = readFileSync(wallet, 'utf8');
  assert.ok(!backup.includes(password) && !backup.includes('BEGIN PRIVATE KEY'));
  return { dir, wallet, address, backup, run, checkOutput };
}

test('offline wallet rejects overwrite and bad passwords, then restores from a copy', t => {
  const { dir, wallet, address, backup, run } = fixture(t);
  run(['create', '--wallet', wallet], { fail: true });
  assert.ok(readFileSync(wallet, 'utf8') === backup, 'existing wallet was changed');
  const restored = join(dir, 'restored.json');
  copyFileSync(wallet, restored);
  rmSync(wallet);
  const args = ['address', '--wallet', restored];
  run(args, { wrongPassword: true, fail: true });
  assert.equal(run(args).address, address);
  assert.ok(readFileSync(restored, 'utf8') === backup, 'backup was changed during restore');
});

test('offline signer leaves the ledger untouched and emits a spendable, non-overwritable payment', t => {
  const { dir, wallet, address, backup, run, checkOutput } = fixture(t);
  const ledger = join(dir, 'chain.json');
  const out = join(dir, 'signed.json');
  const recipient = createWallet().address;
  const miner = createWallet().address;
  const source = new Chain();
  source.mine(address);
  const snapshot = JSON.stringify(source.snapshot());
  writeFileSync(ledger, snapshot);

  const args = ['sign', '--wallet', wallet, '--ledger', ledger, '--to', recipient,
    '--amount', '2.5', '--out', out];
  run(args, { wrongPassword: true, fail: true });
  assert.equal(existsSync(out), false);
  const receipt = run(args);
  const raw = readFileSync(out, 'utf8');
  checkOutput(raw);
  const tx = JSON.parse(raw);
  assert.equal(receipt.txid, txid(tx));
  run(args, { fail: true });
  assert.equal(readFileSync(out, 'utf8'), raw);
  assert.equal(readFileSync(ledger, 'utf8'), snapshot);
  assert.ok(readFileSync(wallet, 'utf8') === backup, 'signer modified the wallet');

  // The signing process has exited. A separate verifier uses only public data.
  const node = Chain.fromSnapshot(JSON.parse(readFileSync(ledger, 'utf8')));
  node.mine(miner, [tx]);
  assert.equal(node.balance(recipient), 2.5 * UNIT);
  assert.equal(node.balance(address), 47.5 * UNIT);
  assert.equal(node.balance(miner), 50 * UNIT);
  assert.equal(node.verify(), true);
});
