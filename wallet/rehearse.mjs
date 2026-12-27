// Restore only into a new disposable, disconnected regtest environment.
// Optional read-only comparison against a named, already locked lab wallet.
// Never issue keys, unlock, sign or broadcast.
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,mkdtempSync,openSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {debuglog,isDeepStrictEqual,parseArgs} from 'node:util';
import {copySet,verifySet} from './backup-set.mjs';
import {listReservations,validateRoot} from './reservations.mjs';
import {readRequests} from './requests.mjs';
import {readPoolState} from './pool-state.mjs';
import {createComparisonReader} from './rpc.mjs';

const genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const offline=JSON.parse(readFileSync(new URL('../evidence/v0.8/stability.json',import.meta.url))).daemon_sha256;
const usage='Use node wallet/rehearse.mjs --binary bin/qbitd-lab --set /private/backup --fingerprint SHA256 [--current /private/datadir [--wallet NAME --rpcport PORT]]';
const nested=(a,b)=>a===b || b.startsWith(a+sep);

class PoolMismatch extends Error {}

function requireCheck(ok) {
  if (!ok) throw new Error('Backup rehearsal could not be verified');
}

export function rehearsalOptions(args) {
  const parsed=parseArgs({args,allowPositionals:false,tokens:true,
    options:{binary:{type:'string'},set:{type:'string'},fingerprint:{type:'string'},current:{type:'string'},wallet:{type:'string'},rpcport:{type:'string'}}});
  const {binary,set,fingerprint,current,wallet,rpcport}=parsed.values;
  const path=x=>typeof x==='string' && x!=='/' && resolve(x)===x && !/[\x00-\x1f\x7f]/.test(x);
  requireCheck(parsed.tokens.length===Object.keys(parsed.values).length && binary &&
    !/[\x00-\x1f\x7f]/.test(binary) && path(set) && /^[0-9a-f]{64}$/.test(fingerprint) &&
    (current===undefined || (path(current) && !nested(set,current) && !nested(current,set))));
  const result={binary:resolve(binary),set,fingerprint,current};
  if (wallet!==undefined || rpcport!==undefined) {
    requireCheck(current && typeof wallet==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(wallet) &&
      typeof rpcport==='string' && /^[1-9][0-9]{0,4}$/.test(rpcport) && Number(rpcport)<=65535);
    result.live={name:wallet,port:Number(rpcport),datadir:current};
  }
  return result;
}

function quiet() {
  requireCheck(!['http','https','net','http2'].some(s=>debuglog(s).enabled) &&
    process.env.NODE_USE_ENV_PROXY!=='1' && ![process.env.NODE_OPTIONS,...process.execArgv]
      .some(s=>/--use[-_]env[-_]proxy/.test(s)));
}

function trustedBinary(path) {
  // The reference client and P2P binary are never valid rehearsal targets.
  const fd=openSync(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
  try {
    const s=fstatSync(fd);
    requireCheck(s.isFile() && s.size>0 && s.size<=128*1024*1024 && !(s.mode&0o022));
    requireCheck(createHash('sha256').update(readFileSync(fd)).digest('hex')===offline);
  } finally { closeSync(fd); }
}

function tempParent(set,current) {
  const base=tmpdir();
  if (base==='/tmp') {
    const s=lstatSync(base);
    requireCheck(s.isDirectory() && s.uid===lstatSync('/').uid && Boolean(s.mode&0o1000));
  } else validateRoot(base);
  requireCheck(!nested(set,base) && (!current || !nested(current,base)));
  return base;
}

async function isolated(node) {
  const {rpc,version}=node;
  const net=await rpc('getnetworkinfo');
  const chain=await rpc('getblockchaininfo');
  requireCheck(version===320100 && net.connections===0 && net.networkactive===false &&
    (await rpc('getpeerinfo')).length===0 && chain.chain==='regtest' &&
    chain.blocks===0 && chain.bestblockhash===genesis);
}

// Require an explicit, disconnected current node. The comparison runs on
// both sides of the disposable restore and again after staging, if requested.
export async function compareCurrent(reader,live,expected,previous) {
  const {rpc,wallet}=reader;
  async function disconnected() {
    const net=await rpc('getnetworkinfo');
    requireCheck(net?.version===320100 && net.connections===0 && net.networkactive===false &&
      (await rpc('getblockchaininfo'))?.chain==='regtest' && await rpc('getblockhash',0)===genesis &&
      isDeepStrictEqual(await rpc('getpeerinfo'),[]));
  }
  await disconnected();
  const state=await readPoolState(wallet,live.name);
  requireCheck(previous===undefined || isDeepStrictEqual(previous,state));
  requireCheck(isDeepStrictEqual(await readRequests(wallet,live.datadir),expected.requests));
  requireCheck(isDeepStrictEqual(await readPoolState(wallet,live.name),state));
  await disconnected();
  return state;
}

async function inspect(node,root,expected,pool) {
  await isolated(node);
  const rpc=node.rpc;
  const name='rehearsal';
  requireCheck(isDeepStrictEqual(await rpc('listwallets'),[]));
  const loaded=await rpc('restorewallet',name,join(root,'wallet.dat'));
  requireCheck(loaded.name===name && (!loaded.warnings || loaded.warnings.length===0));
  requireCheck(isDeepStrictEqual(await rpc('listwallets'),[name]));
  const wallet=rpc.wallet(name);
  requireCheck((await wallet('getqbitbalance')).wallet_locked===true);
  const restored=await readRequests(wallet,root);
  requireCheck(isDeepStrictEqual(restored,expected.requests) &&
    isDeepStrictEqual(listReservations(root),expected.reservations));
  if (pool && !isDeepStrictEqual(await readPoolState(wallet,name),pool)) {
    throw new PoolMismatch('The backup and current wallet have different key pools or remaining address counts.');
  }
  await rpc('unloadwallet',name);
  requireCheck(isDeepStrictEqual(await rpc('listwallets'),[]));
  await isolated(node);
}

export async function checkedRestore(args,signal) {
  signal?.throwIfAborted();
  quiet();
  const {binary,set,fingerprint,current,live}=rehearsalOptions(args);
  trustedBinary(binary);
  const expected=verifySet(set,fingerprint);
  const compare=()=>{
    requireCheck(isDeepStrictEqual(verifySet(set,fingerprint),expected));
    if (current) requireCheck(isDeepStrictEqual(listReservations(current),expected.reservations));
  };
  compare();
  const reader=live && createComparisonReader(live,expected.reservations.map(r=>r.address));
  const pool=live && await compareCurrent(reader,live,expected);
  const verifyCurrent=async()=>{
    signal?.throwIfAborted();
    if (live) await compareCurrent(reader,live,expected,pool);
    compare();
    signal?.throwIfAborted();
  };
  signal?.throwIfAborted();
  const {start}=await import('../core/test-core.mjs');
  const root=mkdtempSync(join(tempParent(set,current),'qbit-rehearse-'));
  try {
    requireCheck(isDeepStrictEqual(copySet(set,fingerprint,root),expected));
    const node=await start(binary,root);
    try {
      signal?.throwIfAborted();
      await inspect(node,root,expected,pool);
    }
    finally { requireCheck(await node.shutdown()===0); }
  } finally { rmSync(root,{recursive:true,force:true}); }
  requireCheck(!lstatSync(root,{throwIfNoEntry:false}));
  await verifyCurrent();
  const report={result:'pass',requests:expected.requests.length,reservations:expected.reservations.length,
    locked:true,disconnected:true,currentCompared:current!==undefined,sourceUnchanged:true,temporaryRemoved:true};
  if (live) report.walletCompared=true;
  return {report,verifyCurrent};
}

export async function rehearse(args,signal) {
  return (await checkedRestore(args,signal)).report;
}

// On a normal signal, wait for any in-flight local RPC and shutdown. A
// cancelled rehearsal must never proceed to the explicit staging operation.
export async function runRecoveryCommand(operation,message,help) {
  const cancelled=new AbortController();
  const cancel=()=>cancelled.abort();
  const signals=['SIGINT','SIGTERM','SIGHUP'];
  for (const signal of signals) process.on(signal,cancel);
  try {
    const result=await operation(process.argv.slice(2),cancelled.signal);
    cancelled.signal.throwIfAborted();
    console.log(JSON.stringify(result,null,2));
  } catch (error) {
    if (error instanceof PoolMismatch) {
      console.error('Wallet key pool mismatch. Preserve both copies. Check the selected wallet and use its latest complete backup.');
    }
    console.error(message);
    console.error(help);
    process.exitCode=1;
  } finally { for (const signal of signals) process.off(signal,cancel); }
}

if (import.meta.main) await runRecoveryCommand(rehearse,
  'Rehearsal failed. Keep both originals. Check the trusted fingerprint, offline binary, reservation history and current locked wallet if selected.',usage);
