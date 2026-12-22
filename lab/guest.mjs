// Runs only inside a disposable guest. Use the shipping CLI and verify the
// guest's own virtual disk after every step. The controller sends no blocks.
import { createInterface } from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync, copyFileSync, existsSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { loadChain, saveChain } from '../store.mjs';
import { formatAmount } from '../chain.mjs';
import { loadLink } from '../link.mjs';
import { fetchChain } from '../peer.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const file = '/data/ledger.json';
const addresses = JSON.parse(readFileSync('/addresses.json'));
const miner = addresses[id === 'A' ? 1 : 2];
const link = loadLink('/link');
if (id === 'A' && !existsSync(file)) copyFileSync('/seed.json', file);
function emit(event, data = {}) {
  console.log('QBIT ' + JSON.stringify({ event, id, boot, ...data }));
}
function disk() {
  if (!existsSync(file)) return { empty: true };
  const c = loadChain(file);
  c.verify();
  return {
    height: c.height, tip: c.tip, work: String(c.work),
    balances: addresses.map(a => formatAmount(c.balance(a))),
  };
}
function payments(list) {
  return list.map(tx => createHash('sha256').update(JSON.stringify(tx)).digest('hex'));
}
function pending() {
  const state = JSON.parse(readFileSync(file + '.pending'));
  if (state.format !== 'qbit-mempool-v1' || !Array.isArray(state.entries)) {
    throw new Error('invalid pool on disk');
  }
  return payments(state.entries);
}
function lastBlockPayments() {
  return payments(loadChain(file).snapshot().at(-1).transactions);
}
let current;
async function stop() {
  if (!current) return;
  const { child, closed } = current;
  if (!child.kill('SIGTERM')) throw new Error('peer not running');
  const [code] = await closed;
  if (code !== 0) throw new Error('unexpected peer exit');
  current = undefined;
}
async function launch(remote, ...args) {
  await stop();
  const child = spawn(process.execPath, [
    '/qbit/peer.mjs', '--file', file, '--port', '4718',
    ...(remote ? ['--link', '/link'] : []), ...args,
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  current = { child, closed };
  const output = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(output, 'line'), closed.then(() => [null])]);
  if (!line) throw new Error('peer failed to start');
  const info = JSON.parse(line);
  if (disk().tip !== info.tip) throw new Error('disk and peer disagree');
  const details = { pending: info.pending };
  if (args.includes('--pool')) {
    details.pendingSHA256 = pending();
    if (details.pendingSHA256.length !== info.pending) throw new Error('pool and peer disagree');
  }
  if (args.includes('--delta')) {
    const { mode, receivedBlocks } = info.sync;
    if (mode !== 'delta' || !Number.isSafeInteger(receivedBlocks) || receivedBlocks < 0) {
      throw new Error('expected incremental synchronization');
    }
    details.sync = { mode, receivedBlocks };
  }
  return details;
}
function nic(state) {
  execFileSync('/bin/ip', ['link', 'set', 'eth0', state]);
}
emit('ready', {
  kernel: release(), ip: link.host, suppliedPayment: existsSync('/fork.qtx'), ...disk(),
  ...(existsSync(file + '.pending') ? { pendingSHA256: pending() } : {}),
});
for await (const cmd of createInterface({ input: process.stdin, terminal: false })) {
  try {
    let details = {};
    switch (cmd) {
      case 'serve': await launch(true); break;
      case 'join':
        details = await launch(true, '--init', '--pull', '4718', '--delta');
        break;
      case 'offer':
        details = await launch(true, '--pool', '--relay', '--tx', '/fork.qtx');
        break;
      case 'receive':
        details = await launch(true, '--init', '--pull', '4718', '--pool', '--relay', '--delta');
        break;
      case 'restore':
        // guest-init.sh disables eth0 before the guest starts on a used disk.
        if (Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1) {
          throw new Error('offline recovery requires interface down');
        }
        details = await launch(false, '--pool');
        details.offline = true;
        break;
      case 'settle':
        nic('up');
        details = await launch(true, '--pool', '--relay', '--mine', miner);
        details.minedSHA256 = lastBlockPayments();
        break;
      case 'confirm':
        details = await launch(true, '--pool', '--relay', '--pull', '4718', '--delta');
        details.minedSHA256 = lastBlockPayments();
        break;
      case 'partition': {
        await stop();
        nic('down');
        let failure;
        try { await fetchChain(4718, link); } catch (error) { failure = error.code; }
        if (!['ENETUNREACH','EHOSTUNREACH','EADDRNOTAVAIL','ABORT_ERR'].includes(failure)) {
          throw new Error('partition was not demonstrated, got ' + failure);
        }
        details = { failure };
        break;
      }
      case 'fork':
        await launch(false, '--pool', '--tx', '/fork.qtx');
        if (disk().height !== 2) throw new Error('queue settled prematurely');
        await launch(false, '--pool', '--mine', miner);
        break;
      case 'grow': {
        // Generate actual PoW inside the guest with deterministic timestamp
        // intervals on each branch. The CLI still validates all blocks.
        await stop();
        const local = loadChain(file);
        const end = id === 'A' ? 11 : 12;
        const gap = id === 'A' ? 5 : 20;
        const base = Math.floor(Date.now() / 1000) - 600;
        while (local.height < end) local.mine(miner, [], base + local.height * gap);
        saveChain(file, local);
        await launch(id === 'A');
        details = { tipBits: local.snapshot().at(-1).bits, syntheticGap: gap };
        break;
      }
      case 'extend': await launch(true, '--mine', miner); break;
      case 'rejoin':
        nic('up');
        details = await launch(true, '--pull', '4718', '--delta', '--pool');
        break;
      case 'compare': {
        const other = await fetchChain(4718, link);
        if (other.tip !== disk().tip || other.work.toString() !== disk().work) throw new Error('different peer tip');
        details = { remoteTip: other.tip };
        break;
      }
      case 'halt': await stop(); break;
      default: throw new Error('unexpected guest command');
    }
    emit(cmd, { ...disk(), ...details });
    if (cmd === 'halt') process.exit(0);
  } catch (error) {
    emit('error', { message: error.message });
    process.exit(1);
  }
}
