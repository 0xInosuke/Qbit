import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../lab/peer-stability.mjs', import.meta.url));

// Observe real child lifetimes without exposing PIDs in the exercise output.
// Stall the third startup with two peers already serving their ledgers.
const probe = `
  import { appendFileSync, readFileSync } from 'node:fs';
  if (process.argv[1].endsWith('/peer.mjs')) {
    appendFileSync(process.env.PEER_LOG, process.pid + '\\n');
    if (process.env.SCENARIO !== 'success' &&
        readFileSync(process.env.PEER_LOG, 'utf8').trim().split('\\n').length === 3) {
      if (process.env.SCENARIO === 'interrupt') process.kill(process.ppid, 'SIGINT');
      await new Promise(() => setInterval(() => {}, 1000));
    }
  }
`;

async function exercise(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'qbit-exercise-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tmp = join(root, 'tmp'), log = join(root, 'children');
  await mkdir(tmp, { mode: 0o700 });
  const timeout = scenario === 'timeout' ? '4000' : '30000';
  const child = spawn(process.execPath, [cli, '--rounds', '3', '--timeout-ms', timeout], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal,
    env: { ...process.env, TMPDIR: tmp, PEER_LOG: log, SCENARIO: scenario,
      NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(probe).toString('base64') },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.deepEqual(await readdir(tmp), []);
  const pids = (await readFile(log, 'utf8')).trim().split('\n').map(Number);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(pids.length, scenario === 'success' ? 12 : 3);
  return { code, stdout, stderr };
}

test('three rotating outages converge and leave no peers or ledgers', { timeout: 40000 }, async t => {
  const { code, stdout, stderr } = await exercise(t, 'success');
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { peers: 3, rounds: 3, recoveries: 3 });
});

for (const scenario of ['timeout', 'interrupt']) {
  test('peer stability cleans up on ' + scenario, { timeout: 10000 }, async t => {
    const { code, stdout, stderr } = await exercise(t, scenario);
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.equal(stderr, scenario === 'timeout' ? 'Peer stability exercise timed out.\n' :
      'Peer stability exercise stopped.\n');
  });
}
