// Pull confirmed blocks over preconfigured private links. Only the local native
// node decides whether a block is valid and which branch has the most work.
import { createHash } from 'node:crypto';
import { listenTransport, requestBlocks } from './relay-transport.mjs';

export const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
export const MAX_BLOCKS = 128;
const MAX_BYTES = 4_000_000;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const height = n => Number.isInteger(n) && n >= 0 && n <= 0x7fffffff;
const sha = data => createHash('sha256').update(data).digest();

function check(ok) {
  if (!ok) throw new Error('Inconsistent private block data');
}

export async function verifyLab(rpc) {
  const net = await rpc('getnetworkinfo');
  const info = await rpc('getblockchaininfo');
  if (net?.version !== 320100 || net.networkactive !== false || net.connections !== 0 ||
      info?.chain !== 'regtest' || info.pruned !== false || await rpc('getblockhash',0) !== GENESIS ||
      !/^getnewqbitaddress\s/.test(await rpc('help','getnewqbitaddress'))) {
    throw new Error('Use an unpruned, disconnected qbitd-lab on regtest');
  }
}

function checkLocator(hashes) {
  check(Array.isArray(hashes) && hashes.length <= 64 && hashes.at(-1) === GENESIS &&
    hashes.every(hash) && new Set(hashes).size === hashes.length);
}

export async function locatorFor(rpc, cursor) {
  const {blocks, bestblockhash} = await rpc('getblockchaininfo');
  check(height(blocks) && hash(bestblockhash));
  const locator = new Set();
  // A stored side branch may take multiple pages to overtake the active
  // chain. Keep the last submitted hash per source until the next page.
  if (cursor && cursor !== GENESIS) locator.add(cursor);
  let step = 1;
  for (let h = blocks; h > 0; h -= step) {
    locator.add(h === blocks ? bestblockhash : await rpc('getblockhash',h));
    if (blocks - h >= 10) step *= 2;
  }
  locator.add(GENESIS);
  const hashes = [...locator];
  checkLocator(hashes);
  return hashes;
}

async function activeAnchor(rpc, locator) {
  for (const id of locator) {
    if (id === GENESIS) return {anchor:id, anchorHeight:0};
    let header;
    try { header = await rpc('getblockheader',id); }
    catch (error) {
      if (error.code === -5) continue; // unknown block
      throw error;
    }
    if (header.confirmations > 0 && height(header.height) && await rpc('getblockhash',header.height) === id) {
      return {anchor:id, anchorHeight:header.height};
    }
  }
  throw new Error('Missing shared genesis');
}

export async function blockBatch(rpc, locator) {
  checkLocator(locator);
  const {blocks:tipHeight,bestblockhash:tip} = await rpc('getblockchaininfo');
  const {anchor,anchorHeight} = await activeAnchor(rpc,locator);
  check(height(tipHeight) && hash(tip) && anchorHeight <= tipHeight);
  const blocks = [];
  let bytes = 0;
  for (let h = anchorHeight+1; h <= tipHeight && blocks.length < MAX_BLOCKS; ++h) {
    const id = await rpc('getblockhash',h);
    const hex = await rpc('getblock',id,0);
    check(typeof hex === 'string' && hex.length >= 162 && hex.length <= 2*MAX_BYTES);
    bytes += hex.length/2;
    if (bytes > MAX_BYTES) break;
    blocks.push(hex);
  }
  // Allow new blocks, but retry a read that straddled a reorganization.
  check(await rpc('getblockhash',tipHeight) === tip);
  return {version:1,genesis:GENESIS,anchor,anchorHeight,tip,tipHeight,blocks};
}

function checkPage(locator, data) {
  checkLocator(locator);
  check(data?.version === 1 && data.genesis === GENESIS && locator.includes(data.anchor) &&
    hash(data.tip) && height(data.anchorHeight) && height(data.tipHeight) &&
    Array.isArray(data.blocks) && data.blocks.length <= MAX_BLOCKS);
  const {anchor,anchorHeight,tip,tipHeight,blocks} = data;
  const end = anchorHeight + blocks.length;
  check(end <= tipHeight && (blocks.length > 0 || end === tipHeight));
  const seen = new Set([anchor]);
  let previous = anchor, bytes = 0;
  for (const raw of blocks) {
    check(typeof raw === 'string' && raw.length >= 162 && raw.length % 2 === 0);
    bytes += raw.length / 2;
    check(bytes <= MAX_BYTES && /^[0-9a-f]+$/.test(raw));
    const header = Buffer.from(raw.slice(0,160),'hex');
    check(Buffer.from(header.subarray(4,36)).reverse().toString('hex') === previous);
    previous = sha(sha(header)).reverse().toString('hex');
    check(!seen.has(previous));
    seen.add(previous);
  }
  check(end === tipHeight ? previous === tip : !seen.has(tip));
  return [...seen].slice(1);
}

// Check framing before the first mutation. If Core rejects a later block,
// retain the valid prefix and its counters, and discard the peer cursor.
export async function applyBatch(rpc, locator, data, counts = {accepted:0,duplicate:0}) {
  const ids = checkPage(locator,data);
  const last = ids.at(-1);
  counts.staged ??= 0;
  check((await rpc('getblockheader',data.anchor)).height === data.anchorHeight);
  for (const [index,hex] of data.blocks.entries()) {
    const result = await rpc('submitblock',hex);
    if (result === null) ++counts.accepted;
    else if (result === 'duplicate' || result === 'inconclusive') {
      // Core can store a lower-work side branch without connecting its
      // scripts yet. Require the exact stored body before following it.
      check(await rpc('getblock',ids[index],0) === hex);
      if (result === 'duplicate') ++counts.duplicate;
      else ++counts.staged;
    } else throw new Error('Native node refused block');
  }
  const end = data.anchorHeight + data.blocks.length;
  if (last) {
    const header = await rpc('getblockheader',last);
    check(header.height === end);
    if (header.confirmations < 0) {
      const tips = await rpc('getchaintips');
      // A replay after restart can stop inside an already stored branch.
      const tip = tips.find(t=>t.hash === last);
      if (tip) check(['valid-headers','valid-fork','active'].includes(tip.status));
      else check(counts.duplicate === data.blocks.length);
    }
  }
  return {accepted:counts.accepted,staged:counts.staged,duplicate:counts.duplicate,
    cursor:end < data.tipHeight ? last : undefined};
}

export async function startPrivateRelay({rpc,link,port=4719}) {
  await verifyLab(rpc);
  const stop = await listenTransport({link,port,serve:locator=>blockBatch(rpc,locator)});
  const cursors = new Map();
  let pending, closed = false;
  async function round() {
    const base = await locatorFor(rpc);
    let queue = Promise.resolve();
    // Fetch independently so an unreachable peer cannot hold up adoption
    // from another. Submit serially to make duplicate counts reproducible.
    const sources = await Promise.all(link.remotes.map(async host=>{
      const entry = {host,ok:false,received:0,accepted:0,staged:0,duplicate:0,bytes:0};
      const cursor = cursors.get(host);
      const locator = cursor && !base.includes(cursor) ? [cursor,...base] : base;
      try {
        const {data,bytes} = await requestBlocks(link,host,port,locator);
        entry.bytes = bytes;
        if (Array.isArray(data?.blocks)) entry.received = data.blocks.length;
        const work = queue.then(()=>applyBatch(rpc,locator,data,entry));
        queue = work.catch(()=>{});
        const result = await work;
        // A shorter peer may remain on its own branch. Remember its last
        // stored tip as well, so idle polls do not retransmit that branch.
        if (result.cursor) cursors.set(host,result.cursor);
        else if (data.tip !== GENESIS && !base.includes(data.tip)) cursors.set(host,data.tip);
        else cursors.delete(host);
        entry.ok = true;
      } catch {
        // Retain a good checkpoint across an outage. An invalid reply must
        // never advance the checkpoint or leak remote diagnostics into logs.
        if (entry.bytes) cursors.delete(host);
        entry.error = entry.bytes ? 'block validation failed' : 'peer unavailable';
      }
      return entry;
    }));
    const sum = key => sources.reduce((n,s)=>n+s[key],0);
    return {sources,accepted:sum('accepted'),staged:sum('staged'),received:sum('received'),bytes:sum('bytes')};
  }
  return {
    pull() {
      if (closed) throw new Error('Relay closed');
      return pending ??= round().finally(()=>{ pending = undefined; });
    },
    async close() {
      closed = true;
      await Promise.all([stop(),pending]);
    },
  };
}
