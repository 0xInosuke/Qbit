// Optional JDK 25 cross-check. All source cases are public. Java signs once per invocation.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { keyPathScript } from '../core/keypath.mjs';
import { signedPair } from '../test-support/keypath-fixture.mjs';
import { checkCases, javaCases, javaRow, readCases } from '../test-support/mldsa-vectors.mjs';
import { preparePayment, publicIdentity } from './interop-payment.mjs';
import { withInteropMesh } from './interop-mesh.mjs';

const hex = bytes => bytes.toString('hex');
const fileHash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const source = fileURLToPath(new URL('MlDsaInterop.java', import.meta.url));

async function checkNative(executable, rows) {
  const encode = ({ id, raw, program, digest, signature }) =>
    [id, ...[raw, program, digest, signature].map(hex)].join('\t');
  function run(data) {
    return new Promise((accept, reject) => {
      const child = execFile(resolve(executable), [], { timeout: 20_000 }, (error, stdout, stderr) => {
        if (error && error.code !== 1) return reject(error);
        accept({ status: error?.code ?? 0, stdout, stderr });
      });
      child.stdin.on('error', reject);
      child.stdin.end(data + '\n');
    });
  }
  const result = await run(rows.map(encode).join('\n'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'verified=' + rows.length + '\n');
  // A different payment digest or previous output must fail the actual Core helpers.
  for (const field of ['digest', 'program']) {
    const changed = { ...rows[2], [field]: rows[0][field] };
    const refused = await run(encode(changed));
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.equal(refused.stderr, 'Invalid witness at row 1\n');
  }
  return { accepted: rows.length, rejected: 2, binarySha256: fileHash(executable) };
}

async function interop({ classes, core, p2p }) {
  const vectors = readCases();
  const nodeVerdicts = checkCases(vectors);
  const pair = signedPair();
  const subset = javaCases(vectors);
  const batch = [...subset, ...pair];
  const args = classes ? ['-cp', resolve(classes), 'MlDsaInterop'] : [source];
  const started = new Date().toISOString();
  const child = spawn('java', args, { stdio: ['pipe', 'pipe', 'inherit'], timeout: 240_000 });
  const done = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const reader = lines[Symbol.asyncIterator]();
  let writeError;
  child.stdin.on('error', error => { writeError = error; });
  try {
    child.stdin.write([batch.length, ...batch.map(javaRow)].join('\n') + '\n');
    const header = await reader.next();
    if (header.done) throw (await done).error ?? writeError ?? new Error('Java did not finish verification');
    const fields = header.value.split('\t');
    assert.equal(fields.length, 5);
    const [count, passed, malformed, runtime, encoded] = fields;
    assert.equal(Number(count), batch.length);
    assert.equal(Number(passed), batch.filter(row => row.valid).length);
    assert.match(malformed, /^\d+$/);
    assert.ok(Number(malformed) <= batch.length - Number(passed));
    assert.match(runtime, /^25[.\-+]/);
    assert.match(encoded, /^[0-9a-f]{3948}$/);
    const identity = publicIdentity(Buffer.from(encoded, 'hex'));

    let javaWitness;
    async function signOnce(input) {
      assert.equal(javaWitness, undefined);
      const { digest, assemble, spendId } = preparePayment(input, identity);
      child.stdin.end(hex(digest) + '\n');
      const reply = await reader.next();
      assert.match(reply.value, /^[0-9a-f]{6618}$/);
      assert.equal((await reader.next()).done, true);
      assert.deepEqual(await done, { code: 0, signal: null });
      const signature = Buffer.from(reply.value, 'hex');
      const wire = assemble(signature);
      javaWitness = { inputTxid: input.txid, vout: input.vout, destination: hex(input.destination),
        amountSats: input.amountSats, spendId, digest: hex(digest), publicDer: encoded, signature: hex(signature) };
      return wire;
    }

    let network = null;
    if (p2p) {
      network = await withInteropMesh(resolve(p2p), identity.script, signOnce);
      assert.equal(javaWitness.spendId, network.spend.txid);
      network.binarySha256 = fileHash(p2p);
    } else {
      await signOnce({ txid: hex(randomBytes(32)), vout: 0, amountSats: 700_000_000,
        destination: keyPathScript(generateKeyPairSync('ml-dsa-65').publicKey) });
    }
    const witness = { id: 'java', raw: identity.raw, program: identity.script.subarray(2),
      digest: Buffer.from(javaWitness.digest, 'hex'), signature: Buffer.from(javaWitness.signature, 'hex') };
    const native = core ? await checkNative(core, [...pair, witness]) : null;
    return {
      started, completed: new Date().toISOString(), node: process.version, openssl: process.versions.openssl,
      nodeVerdicts, java: { runtime, provider: 'SUN', vectors: subset.length,
        accepted: Number(passed) - pair.length, malformed: Number(malformed),
        rejected: batch.length - Number(passed) - Number(malformed), nodeWitnesses: pair.length },
      javaWitness, native, network,
    };
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  }
}

const { values } = parseArgs({ options: {
  classes: { type: 'string' }, core: { type: 'string' }, p2p: { type: 'string' },
} });
console.log(JSON.stringify(await interop(values), null, 2));
