// Re-announce an existing two-transaction dependency through a trusted local
// QBIT Core node. Core remains responsible for signature and consensus checks.
import { createHash } from 'node:crypto';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const id = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const hex = (s,n) => typeof s === 'string' && s.length === 2*n && /^[0-9a-f]+$/.test(s);
const sha = bytes => createHash('sha256').update(bytes).digest();
const digest = bytes => sha(sha(bytes)).reverse().toString('hex');
const local = addr => typeof addr === 'string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(addr) &&
  Number(addr.split(':')[1]) <= 65535;

function check(ok,message='Inconsistent or unsupported native payment pair') {
  if (!ok) throw new Error(message);
}

function sats(coins) {
  const n = Math.round(coins * 100_000_000);
  check(Number.isSafeInteger(n) && n > 0 && n <= 2_100_000_000_000_000 && n / 100_000_000 === coins);
  return n;
}

async function network(rpc) {
  const chain = await rpc('getblockchaininfo');
  const net = await rpc('getnetworkinfo');
  check(chain?.chain === 'regtest' && chain.pruned === false && chain.initialblockdownload === false &&
    id(chain.bestblockhash) && net?.version === 320100 && net.networkactive === true && net.connections > 0 &&
    await rpc('getblockhash',0) === GENESIS && /^getnewqbitaddress\s/.test(await rpc('help','getnewqbitaddress')),
    'Expected a connected QBIT loopback lab');
  const rows = await rpc('getpeerinfo');
  check(Array.isArray(rows) && rows.every(p=>local(p.addr) && local(p.addrbind)),'Non-loopback peer');
  const peers = rows.filter(p=>p.version > 0 && p.relaytxes === true).length;
  check(peers > 0,'No peer accepting transaction relay');
  return {tip:chain.bestblockhash,peers};
}

function graph(entry,parent,child) {
  check(entry?.ancestorcount === (parent ? 2 : 1) && entry.descendantcount === (child ? 2 : 1) &&
    Array.isArray(entry.depends) && entry.depends.length === (parent ? 1 : 0) &&
    (!parent || entry.depends[0] === parent) &&
    Array.isArray(entry.spentby) && entry.spentby.length === (child ? 1 : 0) &&
    (!child || entry.spentby[0] === child),'Expected an isolated parent and child');
}

function payment(tx,txid,entry,outputs,previous) {
  check(tx?.txid === txid && tx.version === 2 && !tx.blockhash && (tx.confirmations ?? 0) === 0 &&
    Array.isArray(tx.vin) && tx.vin.length === 1 && Array.isArray(tx.vout) && tx.vout.length === outputs);
  const input = tx.vin[0];
  check(id(input.txid) && Number.isInteger(input.vout) && input.vout >= 0 && input.vout < 0xffffffff &&
    input.scriptSig?.hex === '' && Array.isArray(input.txinwitness) && input.txinwitness.length === 2);
  const [signature,key] = input.txinwitness;
  check(hex(signature,3309) && hex(key,1952) &&
    previous?.scriptPubKey?.hex === '5220'+sha(Buffer.from(key,'hex')).toString('hex'));

  // This narrow shape has one empty scriptSig, 34-byte output scripts and
  // one two-item witness. Verify both hashes and bind amounts and scripts
  // to the exact serialization we will give back to Core.
  const witnessAt = 49 + outputs*43;
  const size = witnessAt + 1 + 3 + 3309 + 3 + 1952 + 4;
  check(hex(tx.hex,size) && tx.size === size && id(tx.hash) && tx.hash === entry.wtxid);
  const raw = Buffer.from(tx.hex,'hex');
  const stripped = Buffer.concat([raw.subarray(0,4),raw.subarray(6,witnessAt),raw.subarray(-4)]);
  check(digest(raw) === tx.hash && digest(stripped) === txid &&
    raw.readUInt32LE(0) === 2 && tx.hex.slice(8,14) === '000101' &&
    raw.subarray(7,39).toString('hex') === Buffer.from(input.txid,'hex').reverse().toString('hex') &&
    raw.readUInt32LE(39) === input.vout && raw[43] === 0 && raw[48] === outputs &&
    raw.subarray(witnessAt,-4).toString('hex') === '02fded0c'+signature+'fda007'+key);
  const weight = 3*stripped.length + size;
  check(tx.weight === weight && entry.weight === weight && tx.vsize === Math.ceil(weight/4) &&
    entry.vsize_bip141 === tx.vsize);

  let remaining = sats(previous.value);
  for (const [n,out] of tx.vout.entries()) {
    const offset = 49 + 43*n;
    const amount = sats(out.value);
    check(out.n === n && /^5220[0-9a-f]{64}$/.test(out.scriptPubKey?.hex) &&
      raw.readBigUInt64LE(offset) === BigInt(amount) && raw[offset+8] === 34 &&
      raw.subarray(offset+9,offset+43).toString('hex') === out.scriptPubKey.hex);
    remaining -= amount;
  }
  check(remaining === sats(entry.fees?.base),'Incorrect payment fee');
  return remaining;
}

async function snapshot(rpc,parentId,childId) {
  const {tip,peers} = await network(rpc);
  const parent = await rpc('getrawtransaction',parentId,true);
  const child = await rpc('getrawtransaction',childId,true);
  const funding = parent?.vin?.[0];
  const parentVout = child?.vin?.[0]?.vout;
  check(id(funding?.txid) && Number.isInteger(funding.vout) && funding.vout >= 0 && funding.vout < 0xffffffff &&
    child?.vin?.[0]?.txid === parentId && [0,1].includes(parentVout));
  // Exclude the mempool so the confirmed coin spent by the parent is visible.
  const coin = await rpc('gettxout',funding.txid,funding.vout,false);
  check(coin?.bestblock === tip && coin.confirmations >= (coin.coinbase ? 100 : 1),'Missing confirmed input');
  const first = await rpc('getmempoolentry',parentId);
  const second = await rpc('getmempoolentry',childId);
  graph(first,null,childId);
  graph(second,parentId,null);
  const parentFeeSats = payment(parent,parentId,first,2,coin);
  const childFeeSats = payment(child,childId,second,1,parent.vout[parentVout]);
  return {tip,peers,parentVout,parentFeeSats,childFeeSats,parent:parent.hex,child:child.hex};
}

export async function relayPair(rpc,parentId,childId,options={}) {
  check(typeof rpc === 'function' && id(parentId) && id(childId) && parentId !== childId,'Invalid pair IDs');
  check(options && Object.getPrototypeOf(options) === Object.prototype &&
    Reflect.ownKeys(options).every(k=>k === 'confirm') &&
    (!Object.hasOwn(options,'confirm') || typeof options.confirm === 'boolean'),'Invalid confirmation');
  const confirm = Object.hasOwn(options,'confirm') && options.confirm === true;
  const before = await snapshot(rpc,parentId,childId);
  if (confirm) {
    for (const [name,txid] of [['parent',parentId],['child',childId]]) {
      const now = await snapshot(rpc,parentId,childId);
      check(now.tip === before.tip && now.parent === before.parent && now.child === before.child &&
        await rpc('getrawtransaction',txid,false) === before[name],'Pair changed during relay');
      check(await rpc('sendrawtransaction',before[name]) === txid,'Unexpected relay acknowledgment');
    }
  }
  const {peers,parentVout,parentFeeSats,childFeeSats} = before;
  return {announced:confirm,parentId,childId,parentVout,parentFeeSats,childFeeSats,peers};
}
