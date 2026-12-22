// Runs inside a disposable VM. Commands arrive through its serial console.
// All ledger and payment transfers go through the real TLS-enabled peer CLI.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { createInterface } from 'node:readline';
import { formatAmount } from '../chain.mjs';
import { loadLink } from '../link.mjs';
import { fetchChain } from '../peer.mjs';
import { loadChain } from '../store.mjs';

const id = hostname().slice(-1);
const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const file = '/data/ledger.json';
const addresses = JSON.parse(readFileSync('/addresses.json'));
const link = loadLink('/link');
const port = 4718;
const offline = () => !(Number(readFileSync('/sys/class/net/eth0/flags', 'utf8')) & 1);
const digest = tx => createHash('sha256').update(JSON.stringify(tx)).digest('hex');
const emit = (event, details) => console.log('QBIT ' + JSON.stringify({ id, boot, event, ...details }));

function describe(chain) {
  return {
    height: chain.height, tip: chain.tip, work: String(chain.work),
    balances: addresses.map(address => formatAmount(chain.balance(address))),
  };
}

function disk() {
  if (!existsSync(file)) return { empty: true };
  const chain = loadChain(file);
  chain.verify();
  const state = { ...describe(chain), minedSHA256: chain.snapshot(-1)[0].transactions.map(digest) };
  if (existsSync(file + '.pending')) {
    const cache = JSON.parse(readFileSync(file + '.pending'));
    if (cache.format !== 'qbit-mempool-v1') throw new Error('unexpected cache format');
    state.pendingSHA256 = cache.entries.map(digest);
    state.pending = state.pendingSHA256.length;
  }
  return state;
}

let active;
async function stop() {
  if (!active) return;
  const { child, closed } = active;
  if (!child.kill('SIGTERM') || (await closed)[0] !== 0) throw new Error('unexpected peer exit');
  active = null;
}

async function launch(sources, ...options) {
  await stop();
  const args = ['/qbit/peer.mjs', '--link', '/link', '--port', String(port),
    '--file', file, '--pool', '--relay', ...options];
  if (sources.length) args.push('--delta');
  for (const ip of sources) args.push('--pull', ip + ':' + port);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  active = { child, closed };
  const output = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(output, 'line'), closed.then(() => [null])]);
  if (!line) throw new Error('peer failed to start');
  const status = JSON.parse(line);
  const saved = disk();
  if (saved.tip !== status.tip || saved.work !== status.work || saved.height !== status.height ||
      saved.pending !== status.pending || status.port !== port || !status.relay) {
    throw new Error('unexpected peer status or disk mismatch');
  }
  return { sources, sync: status.sync };
}

// The fixture file is present only in A's initial ramdisk.
const suppliedLedger = existsSync('/seed.json');
if (suppliedLedger && !existsSync(file)) copyFileSync('/seed.json', file);
emit('ready', { kernel: release(), ip: link.host, peers: link.remotes, offline: offline(),
  suppliedLedger, suppliedPayment: existsSync('/fork.qtx'), ...disk() });

for await (const event of createInterface({ input: process.stdin, terminal: false })) {
  try {
    let details = {};
    switch (event) {
      case 'serve': details = await launch([]); break;
      case 'join':
        details = await launch(id === 'B' ? link.remotes.slice(0, 1) : link.remotes, '--init');
        break;
      case 'offer': details = await launch([], '--tx', '/fork.qtx'); break;
      case 'receive':
      case 'confirm':
        // Try the powered-off C before the live source on both A and B.
        details = await launch(link.remotes.toReversed());
        break;
      case 'settle': details = await launch([], '--mine', addresses[2]); break;
      case 'rejoin':
        if (!offline()) throw new Error('restored guest must begin with its interface down');
        execFileSync('/bin/ip', ['link', 'set', 'eth0', 'up']);
        details = await launch(link.remotes);
        break;
      case 'compare': {
        const remoteTips = {};
        const self = disk();
        for (const ip of link.remotes) {
          const candidate = await fetchChain(port, link.forPeer(ip));
          const remote = describe(candidate);
          if (remote.tip !== self.tip || remote.height !== self.height || remote.work !== self.work ||
              remote.balances.some((balance, i) => balance !== self.balances[i])) {
            throw new Error('remote ledger disagrees with local disk');
          }
          remoteTips[ip] = remote.tip;
        }
        details = { remoteTips };
        break;
      }
      case 'halt': await stop(); break;
      default: throw new Error('unknown serial command');
    }
    emit(event, { ...disk(), ...details });
    if (event === 'halt') process.exit(0);
  } catch (error) {
    emit('error', { message: error.message });
    process.exit(1);
  }
}
