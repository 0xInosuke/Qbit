import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { domain, publicIdentity } from '../lab/interop-payment.mjs';
import { checkCases, javaCases, readCases } from '../test-support/mldsa-vectors.mjs';

const lab = fileURLToPath(new URL('../lab/', import.meta.url));

function hasJdk25(tool) {
  const result = spawnSync(tool, ['-version'], { encoding: 'utf8', timeout: 10000 });
  if (result.error?.code === 'ENOENT') return false;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, tool + ' -version failed');
  const version = /^(?:javac |(?:openjdk|java) version ")(\d+)\b/m.exec(result.stdout + result.stderr);
  assert.ok(version, 'Cannot identify ' + tool + ' version');
  return version[1] === '25';
}

function probe(args) {
  const output = execFileSync(process.execPath, [join(lab, 'check-mldsa.mjs'), ...args],
    { encoding: 'utf8', timeout: 260000 });
  const { nodeVerdicts, java, javaWitness, native, network } = JSON.parse(output);
  assert.equal(native, null);
  assert.equal(network, null);
  assert.equal(java.provider, 'SUN');
  assert.match(java.runtime, /^25[.\-+]/);
  assert.equal(java.nodeWitnesses, 2);
  assert.ok([java.rejected, java.malformed].every(n => Number.isSafeInteger(n) && n >= 0));

  const { publicDer, digest, signature } = javaWitness;
  const { key } = publicIdentity(Buffer.from(publicDer, 'hex'));
  const message = Buffer.concat([domain, Buffer.from(digest, 'hex')]);
  assert.ok(verify(null, message, key, Buffer.from(signature, 'hex')), 'Java signature did not verify');
  // Compare outcomes only. Each invocation creates its own keys and payment.
  return { nodeVerdicts, vectors: java.vectors, accepted: java.accepted,
    rejected: java.rejected, malformed: java.malformed };
}

test('offline ML-DSA-65 interoperability with JDK 25', async t => {
  for (const tool of ['java', 'javac']) {
    if (!hasJdk25(tool)) return t.skip('Optional JDK 25 required on PATH: ' + tool);
  }
  const rows = readCases();
  const subset = javaCases(rows);
  const expected = checkCases(subset);
  const nodeVerdicts = checkCases(rows);
  let source;
  await t.test('Java source launcher', () => {
    source = probe([]);
    assert.deepEqual(source.nodeVerdicts, nodeVerdicts);
    assert.equal(source.vectors, subset.length);
    assert.equal(source.accepted, expected.accepted);
    // SUN distinguishes malformed encodings from other negative verdicts.
    assert.equal(source.rejected + source.malformed, expected.rejected);
  });
  await t.test('compiled Java classes', t => {
    const classes = mkdtempSync(join(tmpdir(), 'qbit-mldsa-'));
    t.after(() => rmSync(classes, { recursive: true, force: true }));
    execFileSync('javac', ['-d', classes, join(lab, 'MlDsaInterop.java')], { timeout: 60000 });
    assert.deepEqual(probe(['--classes', classes]), source);
  });
});
