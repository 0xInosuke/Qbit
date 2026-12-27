// Reconcile an incoming signed child already recorded in a locked receiver
// wallet. This operation is restricted to the disconnected native lab.
import { createHash } from 'node:crypto';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const id = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const name = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(s);
const hex = (s,n) => typeof s === 'string' && s.length === n*2 && /^[0-9a-f]+$/.test(s);
const sha = bytes => createHash('sha256').update(bytes).digest();
const hash = bytes => sha(sha(bytes)).reverse().toString('hex');
const empty = arr => Array.isArray(arr) && arr.length === 0;

function check(ok) {
  if (!ok) throw new Error('Unsupported recovery state');
}

function sats(value) {
  const n = Math.round(value * 100_000_000);
  check(Number.isSafeInteger(n) && n > 0 && n <= 21_000_000*100_000_000 && n/100_000_000 === value);
  return n;
}

async function offline(rpc) {
  const net = await rpc('getnetworkinfo');
  check(net?.version === 320100 && net.networkactive === false && net.connections === 0 &&
    empty(await rpc('getpeerinfo')));
  const chain = await rpc('getblockchaininfo');
  check(chain?.chain === 'regtest' && chain.pruned === false && chain.initialblockdownload === false &&
    id(chain.bestblockhash) && await rpc('getblockhash',0) === GENESIS &&
    /^getnewqbitaddress\s/.test(await rpc('help','getnewqbitaddress')) &&
    // The separate wire build removes this RPC even while its P2P is off.
    /^addnode\s/.test(await rpc('help','addnode')) && (await rpc('getmempoolinfo')).loaded === true);
  return chain.bestblockhash;
}

async function locked(rpc,walletName) {
  const wallet = rpc.wallet(walletName);
  const info = await wallet('getwalletinfo');
  check(info?.walletname === walletName && info.unlocked_until === 0 && info.private_keys_enabled === true &&
    !info.external_signer && info.scanning === false);
  return wallet;
}

// The trusted wallet supplies Core's decoded fields. Bind them to the txid,
// signed witness ID, key commitments and exactly the one supported shape.
async function record(wallet,txid,role) {
  const tx = await wallet('gettransaction',txid,false,true);
  const send = role === 'send';
  const outputs = send ? 2 : 1;
  check(tx?.txid === txid && tx.confirmations === 0 && tx.trusted === send && !tx.blockhash &&
    !tx.generated && !tx.replaced_by_txid && !tx.replaces_txid && empty(tx.walletconflicts) &&
    empty(tx.mempoolconflicts) && empty(tx.alternate_wtxids) && tx.details?.length === 1);
  const [detail] = tx.details;
  const d = tx.decoded;
  check(detail.category === role && detail.abandoned === false && detail.amount === tx.amount &&
    d?.txid === txid && d.hash === tx.wtxid && d.version === 2 && d.vin?.length === 1 &&
    d.vout?.length === outputs && hex(tx.hex,send?5407:5364));
  const raw = Buffer.from(tx.hex,'hex');
  const stripped = Buffer.concat([raw.subarray(0,4),raw.subarray(6,-5272),raw.subarray(-4)]);
  const weight = stripped.length*3 + raw.length;
  check(hash(raw) === tx.wtxid && hash(stripped) === txid &&
    d.weight === weight && d.vsize === Math.ceil(weight/4));
  const [input] = d.vin;
  check(id(input.txid) && Number.isInteger(input.vout) && input.vout >= 0 && input.vout < 0xffffffff &&
    input.scriptSig?.hex === '' && input.txinwitness?.length === 2 &&
    raw.readUInt32LE(0) === 2 && raw.subarray(4,7).toString('hex') === '000101' &&
    raw.subarray(7,39).equals(Buffer.from(input.txid,'hex').reverse()) &&
    raw.readUInt32LE(39) === input.vout && raw[43] === 0 && raw[48] === outputs);
  const [sig,key] = input.txinwitness;
  check(hex(sig,3309) && hex(key,1952) &&
    raw.subarray(-5272,-4).toString('hex') === '02fded0c'+sig+'fda007'+key);
  const commitment = '5220'+sha(Buffer.from(key,'hex')).toString('hex');
  check(Number.isInteger(detail.vout) && detail.vout >= 0 && detail.vout < outputs);
  let total = 0;
  for (const [n,out] of d.vout.entries()) {
    const offset = 49 + 43*n;
    const value = sats(out.value);
    check(out.n === n && /^5220[0-9a-f]{64}$/.test(out.scriptPubKey?.hex) &&
      raw.readBigUInt64LE(offset) === BigInt(value) && raw[offset+8] === 34 &&
      raw.subarray(offset+9,offset+43).toString('hex') === out.scriptPubKey.hex);
    total += value;
    if (n === detail.vout) {
      check(!out.ischange && out.value === (send ? -tx.amount : tx.amount) &&
        /^qbcrt1z[a-z0-9]{58}$/.test(detail.address) && detail.address === out.scriptPubKey.address);
      const address = await wallet('getaddressinfo',detail.address);
      check(address.ismine === !send && address.scriptPubKey === out.scriptPubKey.hex);
    } else check(out.ischange === true);
  }
  if (send) check(detail.fee === tx.fee && tx.fee < 0);
  return {tx,d,input,commitment,output:d.vout[detail.vout],total};
}

async function snapshot(rpc,sender,receiver,parentId,childId) {
  const tip = await offline(rpc);
  const payer = await locked(rpc,sender);
  const payee = await locked(rpc,receiver);
  const p = await record(payer,parentId,'send');
  const c = await record(payee,childId,'receive');
  check(c.input.txid === parentId && c.input.vout === p.output.n &&
    c.commitment === p.output.scriptPubKey.hex);
  const coin = await rpc('gettxout',p.input.txid,p.input.vout,false);
  check(coin?.bestblock === tip && coin.confirmations >= (coin.coinbase ? 100 : 1) &&
    coin.scriptPubKey?.hex === p.commitment);
  const prev = await payer('gettransaction',p.input.txid,false,true);
  const source = prev.decoded?.vout?.[p.input.vout];
  check(prev.txid === p.input.txid && prev.confirmations === coin.confirmations &&
    source?.scriptPubKey?.hex === p.commitment && source.value === coin.value &&
    (source.ischange === true || prev.details.some(row=>row.vout === p.input.vout &&
      ['generate','receive'].includes(row.category) && row.amount === coin.value)));
  const parentFeeSats = sats(-p.tx.fee);
  const childFeeSats = sats(p.output.value) - c.total;
  check(sats(coin.value) === p.total + parentFeeSats && childFeeSats > 0);
  const first = await rpc('getmempoolentry',parentId);
  check(first.wtxid === p.tx.wtxid && first.vsize === p.d.vsize && first.ancestorcount === 1 &&
    empty(first.depends) && sats(first.fees.base) === parentFeeSats &&
    await rpc('getrawtransaction',parentId) === p.tx.hex);
  const accepted = !empty(first.spentby);
  const available = await rpc('gettxout',parentId,p.output.n,true);
  if (accepted) {
    check(first.descendantcount === 2 && first.spentby.length === 1 && first.spentby[0] === childId &&
      available === null && await rpc('getrawtransaction',childId) === c.tx.hex);
    const second = await rpc('getmempoolentry',childId);
    check(second.wtxid === c.tx.wtxid && second.vsize === c.d.vsize &&
      second.ancestorcount === 2 && second.descendantcount === 1 &&
      second.depends.length === 1 && second.depends[0] === parentId && empty(second.spentby) &&
      sats(second.fees.base) === childFeeSats);
  } else {
    check(first.descendantcount === 1 && available?.bestblock === tip && available.confirmations === 0 &&
      available.value === p.output.value && available.scriptPubKey?.hex === c.commitment);
    const rows = await rpc('testmempoolaccept',[c.tx.hex]);
    const [preview] = rows;
    check(rows.length === 1 && preview.allowed === true && preview.txid === childId &&
      preview.wtxid === c.tx.wtxid && preview.vsize === c.d.vsize &&
      sats(preview.fees?.base) === childFeeSats);
  }
  return {tip,parent:p.tx.hex,child:c.tx.hex,accepted,summary:{parentId,childId,parentVout:p.output.n,
    recipientSats:c.total,parentFeeSats,childFeeSats}};
}

export async function recoverPair(rpc,sender,receiver,parentId,childId,options={}) {
  if (arguments.length > 6 || typeof rpc !== 'function' || typeof rpc.wallet !== 'function' ||
      !name(sender) || !name(receiver) || sender === receiver || !id(parentId) || !id(childId) ||
      parentId === childId || !options || Object.getPrototypeOf(options) !== Object.prototype ||
      !Reflect.ownKeys(options).every(k=>k === 'confirm')) throw new Error('Invalid recovery request');
  const flag = Object.getOwnPropertyDescriptor(options,'confirm');
  if (flag && typeof flag.value !== 'boolean') throw new Error('Invalid recovery confirmation');
  try {
    const inspect = () => snapshot(rpc,sender,receiver,parentId,childId);
    const first = await inspect();
    const result = (accepted,submitted) => ({...first.summary,alreadyPresent:accepted,submitted});
    if (first.accepted || !flag?.value) return result(first.accepted,false);
    const unchanged = row => row.tip === first.tip && row.parent === first.parent && row.child === first.child;
    const now = await inspect();
    check(unchanged(now));
    if (now.accepted) return result(true,false);
    check(await offline(rpc) === first.tip);
    // A wallet may have retried automatically during the preview. Never
    // request submission if the endpoint already reports a spent output.
    if (await rpc('gettxout',parentId,first.summary.parentVout,true) === null) {
      const concurrent = await inspect();
      check(concurrent.accepted && unchanged(concurrent));
      return result(true,false);
    }
    check(await rpc('sendrawtransaction',now.child) === childId);
    const after = await inspect();
    check(after.accepted && unchanged(after));
    return result(false,true);
  } catch {
    // Never expose underlying RPC diagnostics or signed data. A transport
    // failure can occur after submission, so callers should preview again.
    throw new Error('Could not verify offline recovery. Check the wallet and mempool state.');
  }
}
