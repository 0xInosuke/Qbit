// Rebuild public verification fixtures from pinned offline inputs. Never import signing material.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [source, dest] = process.argv.slice(2);
if (!source || !dest) throw new Error('Usage: node lab/import-mldsa-vectors.mjs INPUT EMPTY_OUTPUT');

const pins = {
  'prompt.json': 'c079f98addbde09bb8a577fa37683fa592a32e82ea116f1de21c91eda8c8c9bb',
  'expectedResults.json': '09404115e6ae01df4d7da39d26923f5e7d0f4f4aa8337968e06151ec322e4013',
  'mldsa_65_verify_test.json': '1ca235f61928421a173a171780beb00264ae9155dc33c52a11e1766cc7979034',
  'fast.vec': '686ff4a261b6836c9a2369a1d92cc8da3ecacba6cbfa55041fd7998bdb670d07',
  'LICENSE': '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd',
};

function input(name) {
  const data = readFileSync(join(source, name));
  assert.equal(createHash('sha256').update(data).digest('hex'), pins[name], name);
  return data.toString('utf8');
}

function bytes(hex) {
  assert.match(hex, /^(?:[a-f0-9]{2})*$/i);
  return Buffer.from(hex, 'hex').toString('base64');
}

function entry(id, publicKey, message, context, signature, valid) {
  assert.equal(typeof valid, 'boolean');
  return { id, publicKey: bytes(publicKey), message: bytes(message),
    context: bytes(context), signature: bytes(signature), valid };
}

// NIST ACVP, external pure ML-DSA only. Join the verdicts by IDs, never by array order.
function group(name) {
  const suite = JSON.parse(input(name));
  assert.deepEqual([suite.vsId, suite.algorithm, suite.mode], [42, 'ML-DSA', 'sigVer']);
  return suite.testGroups.find(g => g.tgId === 3);
}
const prompt = group('prompt.json');
assert.deepEqual([prompt.parameterSet, prompt.signatureInterface, prompt.preHash], ['ML-DSA-65', 'external', 'pure']);
const expected = new Map(group('expectedResults.json').tests.map(t => [t.tcId, t.testPassed]));
const nist = prompt.tests.map(t =>
  entry('acvp-' + t.tcId, t.pk, t.message, t.context, t.signature, expected.get(t.tcId)));
assert.equal(nist.length, 15);

const corpus = JSON.parse(input('mldsa_65_verify_test.json'));
assert.equal(corpus.algorithm, 'ML-DSA-65');
const wycheproof = corpus.testGroups.flatMap(g => g.tests.map(t => {
  assert.ok(['valid', 'invalid'].includes(t.result));
  return entry('wycheproof-' + t.tcId, g.publicKey, t.msg, t.ctx ?? '', t.sig, t.result === 'valid');
}));
assert.equal(wycheproof.length, 210);

// Note 000014 line 7 is a public Verify example. Skip the other lines, including signing cases.
const fields = input('fast.vec').split('\n')[6].trim().split(' ');
assert.equal(fields[0], 'ML-DSA-65.Verify');
assert.deepEqual(fields.slice(5), ['=>', '1']);
const [pk, msg, sig, ctx] = fields.slice(1, 5).map(x => {
  assert.ok(x.startsWith('x'));
  return x.slice(1);
});
const example = entry('standards-7', pk, msg, ctx, sig, true);
const license = input('LICENSE');
mkdirSync(dest, { recursive: true });
function save(name, content) {
  writeFileSync(join(dest, name), content, { flag: 'wx' });
}

function fixtures(name, rows) {
  save(name + '.json', JSON.stringify(rows, null, 2) + '\n');
}
fixtures('acvp', nist);
fixtures('standards', [example]);
for (let i = 0; i < 3; i++) fixtures('wycheproof-' + (i + 1), wycheproof.slice(i * 70, (i + 1) * 70));
save('LICENSE-Wycheproof', license);
