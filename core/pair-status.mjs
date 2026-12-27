// Read-only local evidence for the two-transaction native Qbit fixture.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { debuglog, parseArgs } from 'node:util';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const id = x=>typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const hex = (s,n)=>typeof s === 'string' && s.length === n*2 && /^[0-9a-f]+$/.test(s);
const sha = bytes=>createHash('sha256').update(bytes).digest();
const hash = bytes=>sha(sha(bytes)).reverse().toString('hex');
const local = x=>typeof x === 'string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(x) && +x.split(':')[1]<=65535;
function check(ok) {
  if (!ok) throw new Error('Invalid or inconclusive Qbit pair observation');
}

async function chainState(rpc) {
  const chain = await rpc('getblockchaininfo');
  check(chain?.chain === 'regtest' && chain.pruned === false && chain.initialblockdownload === false &&
    id(chain.bestblockhash) && Number.isSafeInteger(chain.blocks) && chain.blocks >= 0);
  return chain;
}

async function profile(rpc) {
  const chain = await chainState(rpc);
  const net = await rpc('getnetworkinfo');
  check(net?.version === 320100 && typeof net.networkactive === 'boolean' &&
    Number.isSafeInteger(net.connections) && net.connections >= 0 &&
    (net.networkactive || net.connections === 0) && await rpc('getblockhash',0) === GENESIS &&
    /^getnewqbitaddress\s/.test(await rpc('help','getnewqbitaddress')));
  const peers = await rpc('getpeerinfo');
  check(Array.isArray(peers) && peers.length === net.connections && peers.every(p=>local(p.addr) && local(p.addrbind)));
  return chain;
}

// Bind the decoded single-input spending path to the exact serialized
// transaction, witness ID, and independent SHA-256 digest. Core validates
// signatures. No key material or transaction bodies leave the observer.
function inspect(tx,txid,outputs) {
  const start = 49+43*outputs;
  const size = start+5272;
  check(tx?.txid === txid && tx.version === 2 && id(tx.hash) && tx.size === size &&
    hex(tx.hex,size) && Array.isArray(tx.vin) && tx.vin.length === 1 &&
    Array.isArray(tx.vout) && tx.vout.length === outputs);
  const raw = Buffer.from(tx.hex,'hex');
  const stripped = Buffer.concat([raw.subarray(0,4),raw.subarray(6,start),raw.subarray(-4)]);
  const [input] = tx.vin;
  check(hash(raw) === tx.hash && hash(stripped) === txid && tx.weight === 3*stripped.length+size &&
    tx.vsize === Math.ceil(tx.weight/4) && tx.hex.startsWith('02000000000101') && raw[43] === 0 &&
    raw[48] === outputs && id(input.txid) && input.scriptSig?.hex === '' &&
    raw.subarray(7,39).equals(Buffer.from(input.txid,'hex').reverse()) &&
    raw.readUInt32LE(39) === input.vout && input.vout < 0xffffffff &&
    Array.isArray(input.txinwitness) && input.txinwitness.length === 2);
  const [signature,key] = input.txinwitness;
  check(hex(signature,3309) && hex(key,1952) &&
    raw.subarray(start,-4).toString('hex') === '02fded0c'+signature+'fda007'+key);
  for (let n=0;n<outputs;n++) {
    const out = tx.vout[n], pos = 49+43*n;
    const amount = raw.readBigUInt64LE(pos);
    check(out.n === n && raw[pos+8] === 34 && /^5220[0-9a-f]{64}$/.test(out.scriptPubKey?.hex) &&
      raw.subarray(pos+9,pos+43).toString('hex') === out.scriptPubKey.hex &&
      amount > 0n && amount <= 2100000000000000n && out.value === Number(amount)/100_000_000);
  }
  return sha(raw).toString('hex');
}

async function entry(rpc,txid) {
  try {
    const e = await rpc('getmempoolentry',txid);
    check(id(e?.wtxid) && Array.isArray(e.depends) && Array.isArray(e.spentby) &&
      e.depends.every(id) && e.spentby.every(id));
    return {wtxid:e.wtxid,depends:[...e.depends],spentby:[...e.spentby]};
  } catch (error) {
    if (error?.code === -5) return null;
    throw error;
  }
}

async function pool(rpc,ids) {
  check((await rpc('getmempoolinfo')).loaded === true);
  return Promise.all(ids.map(txid=>entry(rpc,txid)));
}

async function block(rpc,chain,ids,blockHash) {
  const row = await rpc('getblock',blockHash,1);
  check(row?.hash === blockHash && Number.isSafeInteger(row.height) && row.height >= 1 &&
    row.height <= chain.blocks && row.confirmations === chain.blocks-row.height+1 &&
    Array.isArray(row.tx) && row.tx.every(id) && new Set(row.tx).size === row.tx.length &&
    row.tx.indexOf(ids[0]) > 0 && row.tx.indexOf(ids[1]) > row.tx.indexOf(ids[0]) &&
    await rpc('getblockhash',row.height) === blockHash);
  return {blockHash,height:row.height,confirmations:row.confirmations};
}

export async function pairStatus(rpc,parentId,childId,options={}) {
  check(typeof rpc === 'function' && id(parentId) && id(childId) && parentId !== childId &&
    options && Object.getPrototypeOf(options) === Object.prototype &&
    Reflect.ownKeys(options).every(k=>k === 'blockHash'));
  const ids = [parentId,childId];
  const blockHash = Object.hasOwn(options,'blockHash') ? options.blockHash : undefined;
  check(blockHash === undefined || id(blockHash));
  const chain = await profile(rpc);
  const mined = blockHash ? await block(rpc,chain,ids,blockHash) : undefined;
  const entries = mined ? undefined : await pool(rpc,ids);
  const seen = mined ? [true,true] : entries.map(Boolean);
  const state = mined ? 'confirmed' : seen.every(Boolean) ? 'pending' : seen.some(Boolean) ? 'partial' : 'unobserved';
  const txs = [], digests = [];
  for (const [i,txid] of ids.entries()) {
    if (!seen[i]) continue;
    const tx = await rpc('getrawtransaction',txid,true,...(mined ? [blockHash] : []));
    digests[i] = inspect(tx,txid,2-i);
    if (mined) {
      check(tx.in_active_chain === true && tx.blockhash === blockHash && tx.confirmations === mined.confirmations);
    } else {
      check(tx.hash === entries[i].wtxid && !tx.blockhash && (tx.confirmations ?? 0) === 0);
    }
    txs[i] = tx;
  }
  if (seen[1]) {
    const [input] = txs[1].vin;
    check(input.txid === parentId && [0,1].includes(input.vout));
    if (seen[0]) {
      const key = Buffer.from(input.txinwitness[1],'hex');
      check(txs[0].vout[input.vout].scriptPubKey.hex === '5220'+sha(key).toString('hex'));
    }
  }
  if (!mined) {
    if (seen[0]) check(entries[0].spentby.includes(childId) === seen[1]);
    if (seen[1]) check(entries[1].depends.includes(parentId) === seen[0]);
    check(JSON.stringify(entries) === JSON.stringify(await pool(rpc,ids)));
  } else {
    check(await rpc('getblockhash',mined.height) === blockHash);
  }
  const after = await chainState(rpc);
  check(after.bestblockhash === chain.bestblockhash && after.blocks === chain.blocks);
  return {state,ids,seen,...(seen.every(Boolean) ? {digests} : {}),...mined};
}

const reads = new Set(['getnetworkinfo','getpeerinfo','getblockchaininfo','getblockhash','getblock',
  'getmempoolinfo','getmempoolentry','getrawtransaction']);
const usage = `Qbit private regtest only. Read pending or mined pair evidence.
node core/pair-status.mjs --datadir DIR --rpcport PORT [--block HASH] PARENT_ID CHILD_ID

Use a dedicated absolute path and its local loopback RPC port.
Without --block only the local mempool is checked. With --block supply
the active block hash containing both transactions in dependency order.`;

export function parseStatusArgs(args) {
  const {values,positionals,tokens} = parseArgs({args,tokens:true,allowPositionals:true,
    options:{datadir:{type:'string'},rpcport:{type:'string'},block:{type:'string'}}});
  const names = tokens.filter(t=>t.kind==='option').map(t=>t.name);
  const {datadir,rpcport,block:blockHash} = values;
  check(new Set(names).size === names.length && typeof datadir === 'string' && isAbsolute(datadir) &&
    !/^[/\\]{2}|[\x00-\x1f\x7f]/.test(datadir) && /^[1-9]\d{0,4}$/.test(rpcport) &&
    Number(rpcport) <= 65535 && (blockHash === undefined || id(blockHash)) &&
    positionals.length === 2 && positionals.every(id) && positionals[0] !== positionals[1]);
  return {datadir,port:Number(rpcport),blockHash,ids:positionals};
}

function client({datadir,port}) {
  check(!debuglog('http').enabled && !debuglog('https').enabled);
  const fd = openSync(join(datadir,'regtest','.cookie'),
    constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let auth;
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.size <= 128 && !(info.mode & 0o077) &&
      (!process.getuid || info.uid === process.getuid()));
    auth = readFileSync(fd,'utf8').trim();
    check(/^__cookie__:[a-f0-9]{64}$/.test(auth));
  } finally { closeSync(fd); }
  let counter = 0;
  return async (method,...params)=>{
    check(reads.has(method) || (method === 'help' && params.length === 1 && params[0] === 'getnewqbitaddress'));
    const id = ++counter;
    const body = JSON.stringify({jsonrpc:'2.0',id,method,params});
    const reply = await new Promise((resolve,reject)=>{
      const fail = ()=>reject(new Error('Local RPC failure'));
      const req = request({hostname:'127.0.0.1',family:4,method:'POST',port,path:'/',auth,agent:false,
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(30_000)},async res=>{
        try {
          check(res.statusCode === 200);
          const chunks = [];
          let size = 0;
          for await (const chunk of res) {
            size += chunk.length;
            check(size <= 9*1024*1024);
            chunks.push(chunk);
          }
          check(res.complete);
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { res.destroy(); fail(); }
      });
      req.once('error',fail);
      req.end(body);
    });
    check(reply?.jsonrpc === '2.0' && reply.id === id);
    if (reply.error) {
      check(Number.isInteger(reply.error.code) && !Object.hasOwn(reply,'result'));
      throw Object.assign(new Error('Local RPC failure'),{code:reply.error.code});
    }
    check(Object.hasOwn(reply,'result'));
    return reply.result;
  };
}

async function main(args) {
  if (args.length === 1 && ['-h','--help'].includes(args[0])) return console.log(usage);
  const options = parseStatusArgs(args);
  console.log(JSON.stringify(await pairStatus(client(options),...options.ids,{blockHash:options.blockHash})));
}

if (import.meta.main) main(process.argv.slice(2)).catch(()=>{
  console.error('Pair status could not be verified. Check --help, node readiness, IDs and any supplied block hash.');
  process.exitCode = 1;
});
