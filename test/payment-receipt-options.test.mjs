import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_MONEY } from '../core/bitcoin-rules.mjs';
import { options } from '../core/payment-status.mjs';
import { name, tip } from '../test-support/payment-scenario.mjs';

const address = 'qbcrt1z' + 'p'.repeat(58);
const previousBlock = 'bc'.repeat(32);
const flags = ['--receipt=0', '--recipient=' + address, '--amount-sats=250000000'];

function parser(t) {
  const datadir = mkdtempSync(join(tmpdir(), 'qbit-receipt-'));
  t.after(() => rmSync(datadir, { recursive: true, force: true }));
  return (...args) => options(['--datadir', datadir, ...args, name, tip]);
}

test('a reviewed recipient output implies reconciliation and accepts a prior block', t => {
  const parse = parser(t);
  const expected = {
    ...parse(), reconcile: true, receipt: { vout: 0, address, sats: 250_000_000 },
  };
  assert.deepEqual(parse('--receipt', '0', '--recipient', address, '--amount-sats', '250000000'), expected);
  assert.deepEqual(parse('--reconcile', ...flags, '--previous-block', previousBlock),
    { ...expected, previousBlock });
  assert.equal(Object.hasOwn(parse(), 'receipt'), false);
});

test('receipt fields form a single complete request and exclude change and competitor checks', t => {
  const parse = parser(t);
  for (const flag of flags) {
    assert.throws(() => parse(flag));
    assert.throws(() => parse(...flags.filter(other => other !== flag)));
    assert.throws(() => parse(...flags, flag));
  }
  for (const option of ['--change', '--spent-by=' + previousBlock, '--compare=' + previousBlock]) {
    assert.throws(() => parse(...flags, option));
  }
});

test('receipt arguments require output zero and a witness-v2 regtest address', t => {
  const parse = parser(t);
  for (const output of ['', '00', '-0', '+0', '0.0', '1', '0e0', ' 0']) {
    assert.throws(() => parse('--receipt=' + output, flags[1], flags[2]));
  }
  for (const value of ['', address.slice(1), address.slice(0, -1), address + 'p',
    address.toUpperCase(), address.replace('1z', '1q'), address.replace('p', 'i')]) {
    assert.throws(() => parse(flags[0], '--recipient=' + value, flags[2]));
  }
});

test('receipt amounts accept only canonical positive whole satoshis through MAX_MONEY', t => {
  const parse = parser(t);
  const amount = text => parse(flags[0], flags[1], '--amount-sats=' + text).receipt.sats;
  assert.equal(amount('1'), 1);
  assert.equal(amount(String(MAX_MONEY)), Number(MAX_MONEY));
  for (const value of ['', '0', '01', '1.0', '1e8', '0x10', '+1', '-1', ' 1', '1 ',
    '1\n', '2,500', String(MAX_MONEY + 1n), '9007199254740993', '9'.repeat(100)]) {
    assert.throws(() => amount(value));
  }
});
