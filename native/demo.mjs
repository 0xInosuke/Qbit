// Mining is timer-driven. Browser requests never trigger a write.
import assert from 'node:assert/strict';
import { createDemoWallet, fundDemoWallet, startDemoLab } from '../shared/demo-lab.mjs';
import { networkDebugEnabled } from '../shared/rpc-transport.mjs';
import { createReader } from './rpc.mjs';
import { options, startExplorer } from './server.mjs';

async function setup({ rpc, datadir, port }) {
  const wallet = await createDemoWallet(rpc, 'demo', 60);
  const source = await wallet.newAddress();
  const target = await wallet.newAddress();
  const miner = await fundDemoWallet(rpc, source, 1);
  const payment = await wallet.send(target, 7);

  assert.equal(payment.sent, true);
  assert.deepEqual(await rpc('getrawmempool'), [payment.txid]);
  assert.equal((await wallet.client('getwalletinfo')).unlocked_until, 0);

  const read = createReader({ datadir, port });
  return { rpc, read, miner, source, target, txid: payment.txid };
}

export async function fixture(binary) {
  if (networkDebugEnabled()) throw new Error('Disable network diagnostics first');
  return startDemoLab(binary, 'qbit-native-', setup);
}

export async function runDemo({ binary, seconds = 15, port = 4848 }) {
  if (!Number.isInteger(seconds) || seconds < 3 || seconds > 3600) {
    throw new Error('Invalid demo interval');
  }
  const lab = await fixture(binary);
  let server, timer, closing, inflight;
  let height = 101;

  async function finish() {
    clearTimeout(timer);
    try {
      await server?.close();
      await inflight;
    } finally {
      await lab.close();
    }
  }

  function schedule() {
    timer = setTimeout(() => {
      inflight = lab.rpc('generatetoaddress', 1, lab.miner);
      inflight.then(() => {
        if (!closing && ++height < 4095) schedule();
      }, () => {
        console.error('Automatic mining stopped. Restart the disposable lab.');
      });
    }, seconds * 1000);
  }

  try {
    server = await startExplorer({ rpc: lab.read, port });
    schedule();
    return { url: server.url, txid: lab.txid, close: () => closing ??= finish() };
  } catch (error) {
    await finish();
    throw error;
  }
}

if (import.meta.main) {
  try {
    const settings = options(process.argv.slice(2), true);
    const task = runDemo(settings);
    const cleanup = () => task.then(app => app.close()).catch(() => { process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, cleanup);
    const app = await task;
    console.log('Private QBIT explorer at ' + app.url);
    console.log('Follow the test payment at ' + app.url + '/#q=' + app.txid);
    console.log('One block every ' + settings.seconds + ' seconds up to height 4095. Press Ctrl+C to remove the test data.');
  } catch {
    console.error('Cannot start. Use node native/demo.mjs --binary bin/qbitd-lab [--seconds 15] [--port 4848]');
    process.exitCode = 1;
  }
}
