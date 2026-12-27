// Operator interface for existing lab transactions. Never accept raw hex,
// passphrases, remote hosts, arbitrary RPC names or a cookie on the command line.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { debuglog, parseArgs } from 'node:util';
import { relayPair } from './relay-pair.mjs';

const usage = `Qbit local lab only. Use disposable test data.
node core/pair-cli.mjs --datadir DIR --rpcport PORT [--confirm] relay PARENT CHILD
node core/pair-cli.mjs --datadir DIR --rpcport PORT [--confirm] recover SENDER RECEIVER PARENT CHILD

Provide an absolute directory and the matching local RPC port.
PARENT and CHILD are original transaction IDs in dependency order.
relay     Connected qbitd-p2p. Both transactions must be in its pool.
recover   Disconnected qbitd-lab. Both encrypted wallets must be loaded and locked.
Preview by default. Check the IDs and fees before using --confirm.
Local acceptance alone cannot prove peer delivery or block confirmation.`;

function requireValue(valid) {
  if (!valid) throw new Error('Invalid arguments or local RPC state');
}

export function parsePairArgs(args) {
  const {values,positionals,tokens} = parseArgs({args,tokens:true,allowPositionals:true,options:{
    datadir:{type:'string'},rpcport:{type:'string'},confirm:{type:'boolean'},
  }});
  const names = tokens.filter(t=>t.kind==='option').map(t=>t.name);
  const {datadir,rpcport} = values;
  requireValue(new Set(names).size===names.length && typeof datadir==='string' &&
    isAbsolute(datadir) && !/^[/\\]{2}|[\x00-\x1f\x7f]/.test(datadir) &&
    /^[1-9]\d{0,4}$/.test(rpcport) && Number(rpcport)<=65535);
  const [mode,...params] = positionals;
  requireValue((mode==='relay' && params.length===2) || (mode==='recover' && params.length===4));
  const wallets = params.slice(0,-2);
  const ids = params.slice(-2);
  requireValue(wallets.every(name=>/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) &&
    new Set(wallets).size===wallets.length && ids.every(id=>/^[0-9a-f]{64}$/.test(id)) && ids[0]!==ids[1]);
  return {datadir,port:Number(rpcport),mode,params,confirm:values.confirm===true};
}

const reads = new Set(['getnetworkinfo','getpeerinfo','getblockchaininfo','getblockhash','help',
  'getmempoolentry','getmempoolinfo','getrawtransaction','gettxout','testmempoolaccept']);
const walletReads = new Set(['gettransaction','getwalletinfo','getaddressinfo']);

function client({datadir,port,confirm,mode,params}) {
  requireValue(!debuglog('http').enabled && !debuglog('https').enabled);
  const fd = openSync(join(datadir,'regtest','.cookie'),
    constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let auth;
  try {
    const info = fstatSync(fd);
    requireValue(info.isFile() && info.size<=128 && !(info.mode&0o077) &&
      (!process.getuid || info.uid===process.getuid()));
    auth = readFileSync(fd,'utf8').trim();
    requireValue(/^__cookie__:[a-f0-9]{64}$/.test(auth));
  } finally { closeSync(fd); }
  let counter = 0;
  const call = path=>async (method,...args)=>{
    requireValue(path==='/' ? reads.has(method) || (confirm && method==='sendrawtransaction')
      : walletReads.has(method));
    const id = ++counter;
    const body = JSON.stringify({jsonrpc:'2.0',id,method,params:args});
    const reply = await new Promise((resolve,reject)=>{
      const fail = ()=>reject(new Error('Local RPC failure'));
      const req = request({hostname:'127.0.0.1',family:4,method:'POST',port,path,auth,agent:false,
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(30_000)},async res=>{
        try {
          requireValue(res.statusCode===200);
          const chunks = [];
          let length = 0;
          for await (const chunk of res) {
            length += chunk.length;
            requireValue(length<=9*1024*1024);
            chunks.push(chunk);
          }
          requireValue(res.complete);
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch { res.destroy(); fail(); }
      });
      req.once('error',fail);
      req.end(body);
    });
    requireValue(reply?.jsonrpc==='2.0' && reply.id===id && !reply.error && Object.hasOwn(reply,'result'));
    return reply.result;
  };
  const rpc = call('/');
  rpc.wallet = name=>{
    requireValue(mode==='recover' && params.slice(0,2).includes(name));
    return call('/wallet/'+encodeURIComponent(name));
  };
  return rpc;
}

async function main(args) {
  if (args.length===1 && ['-h','--help'].includes(args[0])) return console.log(usage);
  const options = parsePairArgs(args);
  const run = options.mode==='relay' ? relayPair : (await import('./recover-pair.mjs')).recoverPair;
  const result = await run(client(options),...options.params,{confirm:options.confirm});
  console.log(JSON.stringify(result));
}
if (import.meta.main) main(process.argv.slice(2)).catch(()=>{
  console.error('Pair operation could not be verified. Review --help and check both transaction IDs locally before retrying.');
  process.exitCode=1;
});
