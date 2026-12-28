// Ask a trusted loopback node to relay exactly one existing wallet payment.
// A successful RPC acknowledges a local request, not delivery to another peer.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { debuglog, parseArgs } from 'node:util';

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const id = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const hex = x => typeof x === 'string' && x.length > 0 && x.length % 2 === 0 && /^[0-9a-f]+$/.test(x);
const sha = bytes => createHash('sha256').update(bytes).digest();
const empty = value => Array.isArray(value) && value.length === 0;
const local = value => typeof value === 'string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(value) &&
  Number(value.split(':')[1]) <= 65535;

function check(ok,reason='Expected a pending native QBIT wallet payment') {
  if (!ok) throw new Error(reason);
}
function sats(q) {
  const n = Math.round(q * 100_000_000);
  check(Number.isSafeInteger(n) && n > 0 && n <= 2_100_000_000_000_000 && n / 100_000_000 === q);
  return n;
}

async function peers(rpc) {
  const net = await rpc('getnetworkinfo');
  const chain = await rpc('getblockchaininfo');
  check(net?.version === 320100 && chain?.chain === 'regtest' && chain.pruned === false &&
    await rpc('getblockhash',0) === GENESIS &&
    /^getnewqbitaddress\s/.test(await rpc('help','getnewqbitaddress')), 'Wrong QBIT lab profile');
  check(net.networkactive === true && net.connections > 0 && chain.initialblockdownload === false,
    'Node disconnected or still syncing');
  const rows = await rpc('getpeerinfo');
  check(Array.isArray(rows) && rows.every(r=>local(r.addr) && local(r.addrbind)), 'Expected loopback peers');
  const count = rows.filter(r=>r.version > 0 && r.relaytxes === true).length;
  check(count > 0,'No transaction relay peer');
  return count;
}

function checkPending(tx,txid) {
  check(tx?.txid === txid && tx.confirmations === 0 && tx.trusted === true && tx.amount < 0 &&
    tx.fee < 0 && !tx.blockhash && !tx.generated && empty(tx.walletconflicts) &&
    empty(tx.mempoolconflicts) && empty(tx.alternate_wtxids) && Array.isArray(tx.details) &&
    tx.details.length === 1 && tx.details[0].category === 'send' && tx.details[0].abandoned === false);
}

async function inspect(wallet,tx,txid) {
  checkPending(tx,txid);
  const decoded = tx.decoded;
  check(decoded?.txid === txid && decoded.version === 2 && id(tx.wtxid) && decoded.hash === tx.wtxid &&
    typeof tx.hex === 'string' && tx.hex.length <= 800_000 && hex(tx.hex) &&
    sha(sha(Buffer.from(tx.hex,'hex'))).reverse().toString('hex') === tx.wtxid);
  const {vin,vout,vsize} = decoded;
  check(Array.isArray(vin) && vin.length > 0 && vin.length <= 76 &&
    Array.isArray(vout) && [1,2].includes(vout.length) && Number.isSafeInteger(vsize) && vsize > 0);
  const [sent] = tx.details;
  let spent = 0, funded = 0;
  for (const [index,out] of vout.entries()) {
    check(out.n === index && /^5220[0-9a-f]{64}$/.test(out.scriptPubKey?.hex));
    if (index === sent.vout) {
      check(!out.ischange && sent.amount === tx.amount && sent.fee === tx.fee &&
        out.value === -tx.amount && /^qbcrt1z[a-z0-9]{58}$/.test(sent.address) &&
        sent.address === out.scriptPubKey.address);
    } else check(out.ischange === true);
    spent += sats(out.value);
  }
  check(Number.isInteger(sent.vout) && sent.vout >= 0 && sent.vout < vout.length);
  // Match each witness key to its committed, confirmed wallet output. The
  // daemon has already validated the signatures during mempool admission.
  for (const input of vin) {
    check(id(input.txid) && Number.isInteger(input.vout) && input.vout >= 0 && input.scriptSig?.hex === '' &&
      Array.isArray(input.txinwitness) && input.txinwitness.length === 2);
    const [sig,key] = input.txinwitness;
    check(hex(sig) && sig.length === 3309*2 && hex(key) && key.length === 1952*2);
    const prev = await wallet('gettransaction',input.txid,false,true);
    const out = prev.decoded?.vout?.[input.vout];
    check(prev.txid === input.txid && prev.confirmations > 0 && out?.n === input.vout &&
      out.scriptPubKey?.hex === '5220'+sha(Buffer.from(key,'hex')).toString('hex') &&
      (out.ischange === true || prev.details.some(d=>d.vout === input.vout &&
        ['receive','generate'].includes(d.category) && d.amount === out.value)));
    funded += sats(out.value);
  }
  const feeSats = sats(-tx.fee);
  check(funded - spent === feeSats);
  return {amountSats:sats(-tx.amount),feeSats,vsize};
}

export async function reannounce(rpc,walletName,txid,options={}) {
  check(typeof rpc === 'function' && typeof rpc.wallet === 'function' && typeof walletName === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(walletName) && id(txid),'Invalid wallet or transaction ID');
  check(options && Object.getPrototypeOf(options) === Object.prototype &&
    Object.keys(options).every(k=>k === 'confirm') &&
    (!Object.hasOwn(options,'confirm') || typeof options.confirm === 'boolean'),'Invalid confirmation');
  const confirm = Object.hasOwn(options,'confirm') && options.confirm === true;
  let count = await peers(rpc);
  const wallet = rpc.wallet(walletName);
  const info = await wallet('getwalletinfo');
  check(info?.walletname === walletName && info.private_keys_enabled === true &&
    Number.isSafeInteger(info.unlocked_until) && !info.external_signer && info.scanning === false,
    'Expected an encrypted native wallet');
  const tx = await wallet('gettransaction',txid,false,true);
  const summary = await inspect(wallet,tx,txid);
  if (confirm) {
    count = await peers(rpc);
    const current = await wallet('gettransaction',txid);
    checkPending(current,txid);
    check(current.hex === tx.hex && current.wtxid === tx.wtxid);
  }
  const entry = await rpc('getmempoolentry',txid);
  check(entry?.wtxid === tx.wtxid && entry.vsize === summary.vsize &&
    sats(entry.fees?.base) === summary.feeSats && await rpc('getrawtransaction',txid) === tx.hex,
    'Wallet and mempool payment differ');
  if (confirm) check(await rpc('sendrawtransaction',tx.hex) === txid,'Unexpected local relay result');
  return {txid,announced:confirm,...summary,peers:count};
}

// Pin one private cookie for this invocation. Only use a trusted, local lab
// directory and its own loopback port. No environment proxy or HTTP redirects.
function client(datadir,port) {
  check(!debuglog('http').enabled && !debuglog('https').enabled);
  const path = join(datadir,'regtest','.cookie');
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size <= 128 && !(stat.mode & 0o077) &&
    (!process.getuid || stat.uid === process.getuid()));
  const auth = readFileSync(path,'utf8').trim();
  check(/^__cookie__:[a-f0-9]{64}$/.test(auth));
  let seq = 0;
  const call = path => async (method,...params)=>{
    const id = ++seq;
    const body = JSON.stringify({jsonrpc:'2.0',id,method,params});
    const result = await new Promise((accept,reject)=>{
      const fail = ()=>reject(new Error('Local RPC failed'));
      const req = request({hostname:'127.0.0.1',family:4,port,method:'POST',path,
        agent:false,auth,signal:AbortSignal.timeout(30_000),
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
      },async res=>{
        try {
          if (res.statusCode !== 200) { res.destroy(); return fail(); }
          let size = 0;
          const chunks = [];
          for await (const chunk of res) {
            size += chunk.length;
            if (size > 9 * 1024 * 1024) return fail();
            chunks.push(chunk);
          }
          if (!res.complete) return fail();
          accept(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { fail(); }
      });
      req.once('error',fail);
      req.end(body);
    });
    check(result?.jsonrpc === '2.0' && result.id === id && !result.error && Object.hasOwn(result,'result'));
    return result.result;
  };
  const rpc = call('/');
  rpc.wallet = name=>call('/wallet/'+encodeURIComponent(name));
  return rpc;
}

async function main() {
  const {values,positionals,tokens} = parseArgs({allowPositionals:true,tokens:true,options:{
    datadir:{type:'string'},rpcport:{type:'string'},confirm:{type:'boolean'},help:{type:'boolean',short:'h'},
  }});
  if (values.help) {
    console.log(`QBIT loopback lab only. Use disposable test coins.
node core/reannounce.mjs --datadir DIR --rpcport PORT [--confirm] WALLET TXID
Use the running qbitd-p2p node's dedicated directory and RPC port.
Preview by default. --confirm requests relay of the same signed bytes.
The local acknowledgment does not prove peer receipt or confirmation.`);
    return;
  }
  const keys = tokens.filter(t=>t.kind === 'option').map(t=>t.name);
  check(new Set(keys).size === keys.length && positionals.length === 2 &&
    values.datadir && !/^[\\/]{2}|[\x00-\x1f\x7f]/.test(values.datadir) &&
    /^[1-9]\d{0,4}$/.test(values.rpcport) && +values.rpcport <= 65535);
  const rpc = client(values.datadir,+values.rpcport);
  const result = await reannounce(rpc,positionals[0],positionals[1],{confirm:values.confirm === true});
  console.log(JSON.stringify(result));
}

if (import.meta.main) main().catch(()=>{
  console.error('Could not verify the relay request. Check --help, the peer connection and wallet status before retrying.');
  process.exitCode = 1;
});
