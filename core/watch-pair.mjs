// Observe a single, fixed-height private relay trial. The native node owns
// all networking. The observer only reads local state and validates evidence.
import { setTimeout as delay } from 'node:timers/promises';
import { pairStatus } from './pair-status.mjs';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hash = value=>typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const local = addr=>typeof addr === 'string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(addr) &&
  Number(addr.split(':')[1]) <= 65535;
const reads = new Set(['getnetworkinfo','getblockchaininfo','getpeerinfo','getmempoolinfo',
  'getrawmempool','getmempoolentry','getrawtransaction','getblockhash']);

function check(ok) {
  if (!ok) throw new Error('Invalid or interrupted private relay trial');
}

export async function watchPair(rpc,ids,options={}) {
  check(typeof rpc === 'function' && Array.isArray(ids) && ids.length === 2 &&
    hash(ids[0]) && hash(ids[1]) && ids[0] !== ids[1] &&
    options && Object.getPrototypeOf(options) === Object.prototype && Object.hasOwn(options,'budgetMs') &&
    Reflect.ownKeys(options).every(k=>k === 'budgetMs' || k === 'intervalMs'));
  const [parent,child] = ids;
  const {budgetMs,intervalMs=250} = options;
  check(Number.isSafeInteger(budgetMs) && budgetMs >= 0 && budgetMs <= 2147483647 &&
    Number.isSafeInteger(intervalMs) && intervalMs > 0 && intervalMs <= 2147483647);

  let tip,peerId,remote,bound;
  // Use the same guards for the deeper pairStatus reads on completion.
  const read = async (method,...params)=>{
    check(reads.has(method) || (method === 'help' && params.length === 1 && params[0] === 'getnewqbitaddress'));
    const row = await rpc(method,...params);
    if (method === 'getnetworkinfo') {
      check(row?.version === 320100 && row.networkactive === true && row.connections === 1);
    } else if (method === 'getblockchaininfo') {
      check(row?.chain === 'regtest' && row.pruned === false && row.initialblockdownload === false &&
        row.blocks === 101 && hash(row.bestblockhash));
      tip ??= row.bestblockhash;
      check(row.bestblockhash === tip);
    } else if (method === 'getpeerinfo') {
      check(Array.isArray(row) && row.length === 1);
      const [p] = row;
      check(Number.isSafeInteger(p?.id) && p.id >= 0 && p.inbound === true && p.relaytxes === true &&
        Number.isSafeInteger(p.version) && p.version > 0 && local(p.addr) && local(p.addrbind));
      peerId ??= p.id;
      remote ??= p.addr;
      bound ??= p.addrbind;
      check(p.id === peerId && p.addr === remote && p.addrbind === bound);
    } else if (method === 'getmempoolinfo') {
      check(row?.loaded === true);
    }
    return row;
  };
  const guard = async ()=>{
    await read('getblockchaininfo');
    await read('getpeerinfo');
  };
  const firstMs = [null,null];
  let samples = 0, largestGapMs = 0, last, count = 0, digests = null;
  const start = process.hrtime.bigint();
  const elapsed = ()=>Number((process.hrtime.bigint()-start)/1_000_000n);
  await read('getnetworkinfo');
  check(await read('getblockhash',0) === GENESIS && /^getnewqbitaddress\s/.test(await read('help','getnewqbitaddress')));
  await read('getmempoolinfo');
  for (;;) {
    await guard();
    const requestedAt = elapsed();
    const pool = await read('getrawmempool');
    const at = elapsed();
    check(Array.isArray(pool) && pool.length <= 2 && pool.length >= count &&
      (pool.length === 0 || pool.includes(parent)) && (pool.length < 2 || pool.includes(child)));
    if (samples) largestGapMs = Math.max(largestGapMs,at-last);
    ++samples;
    last = at;
    count = pool.length;
    if (count >= 1) firstMs[0] ??= at;
    if (count === 2) {
      firstMs[1] = at;
      const evidence = await pairStatus(read,parent,child);
      check(evidence.state === 'pending' && evidence.digests?.length === 2 && evidence.digests.every(hash));
      digests = evidence.digests;
      break;
    }
    // A slow earlier call must not substitute for a final sample issued
    // at or after the deadline. A zero budget always takes just one poll.
    if (requestedAt >= budgetMs) break;
    const pause = Math.min(intervalMs,budgetMs-at);
    if (pause > 0) await delay(pause);
  }
  await guard();
  await read('getnetworkinfo');
  await read('getmempoolinfo');
  return {budgetMs,intervalMs,elapsedMs:elapsed(),samples,largestGapMs,firstMs,
    state:['unobserved','partial','pending'][count],digests,peerId,tip};
}
