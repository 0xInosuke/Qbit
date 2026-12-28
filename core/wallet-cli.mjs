// Local client for a running qbitd-lab. No external dependencies or P2P.
import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { debuglog, isDeepStrictEqual, parseArgs } from 'node:util';
import { newRequest, readRequests, requestAmount, reservedLabel } from '../wallet/requests.mjs';
import { lookup, validateRoot } from '../wallet/reservations.mjs';
import { readPaymentReview } from '../wallet/payment-review.mjs';
import { createSet } from '../wallet/backup-set.mjs';
import { checkDestination, saveBackup } from '../wallet/request-backup.mjs';

const HELP = `QBIT Core wallet • isolated regtest only, no real funds
node core/wallet-cli.mjs --datadir DIR [--rpcport PORT] COMMAND WALLET [ARGS]

  create  NAME                                      Create an encrypted blank wallet
  load    NAME                                      Load an existing wallet
  new     NAME [LABEL]                              Generate a receive address
  request NAME COINS FILE                           Reserve a new request and back up before display
  requests NAME                                     List verified requests while locked
  balance NAME                                      Show balances in QBIT
  mine    NAME ADDRESS BLOCKS                       Mine 1–101 blocks to this wallet
  review  NAME ADDRESS COINS SAT_PER_VB             Check inputs, fee and change while locked
  pay     NAME ADDRESS COINS SAT_PER_VB REVIEW_ID --confirm
                                                    Confirm the same reviewed payment
  preview NAME ADDRESS COINS SAT_PER_VB             Estimate without broadcasting
  send    NAME ADDRESS COINS SAT_PER_VB --confirm   Submit to the local mempool
  backup-set NAME NEW_DIR                           Back up the locked wallet and full reservation book
  backup  NAME FILE                                 Save a new encrypted backup
  restore NEW_NAME FILE                             Restore and load a lab backup

Uses 127.0.0.1:18443 and DIR/regtest/.cookie by default. Use a dedicated DIR.
Use qbitd-review for review and pay. Review again after a new block or change in inputs.
Create, new, request, pay, preview and send prompt privately or read one UTF-8 line from stdin.
Use a unique test passphrase. Never put it in arguments or environment variables.
Use qbcrt1z addresses, up to 8 decimals in COINS and a positive integer fee rate.
Back up after generating addresses or change. Only restore your own lab backups.`;

const GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const ADDRESS = /^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
const controls = /[\x00-\x1f\x7f]/;
class CliError extends Error {}
function check(ok, message = 'Unexpected response from qbitd-lab.') {
  if (!ok) throw new CliError(message);
}

export function options(argv=process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({ args:argv, allowPositionals:true, tokens:true, options:{
      datadir:{type:'string'}, rpcport:{type:'string',default:'18443'},
      confirm:{type:'boolean'}, help:{type:'boolean',short:'h'},
    }});
  } catch { throw new CliError('Invalid options. See --help.'); }
  const {datadir,rpcport,confirm,help} = parsed.values;
  if (help) return;
  const [command,name,...args] = parsed.positionals;
  const counts = {create:[0],load:[0],new:[0,1],request:[2],requests:[0],balance:[0],mine:[2],review:[3],pay:[4],preview:[3],send:[3],backup:[1],'backup-set':[1],restore:[1]};
  check(Object.hasOwn(counts,command) && counts[command].includes(args.length), 'Invalid command or arguments. See --help.');
  const local = value => value && !controls.test(value) && !/^[\\/]{2}/.test(value);
  check(local(datadir), 'Specify --datadir DIR for the running lab.');
  check(/^[1-9]\d{0,4}$/.test(rpcport) && +rpcport <= 65535, 'Invalid RPC port.');
  check(name && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name), 'Use a simple wallet name without paths.');
  check(['send','pay'].includes(command) === Boolean(confirm), 'Only send and pay require --confirm.');
  check(args.every(s => !controls.test(s)), 'Control characters are not allowed.');
  if (command === 'new') check(args[0] !== '*' && !reservedLabel(args[0]) && (args[0]?.length ?? 0) <= 256, 'Invalid address label.');
  if (command==='review' || command==='pay') {
    const flags=parsed.tokens.filter(t=>t.kind==='option').map(t=>t.name);
    check(flags.length===new Set(flags).size,'Duplicate review option.');
    if (command==='pay') check(/^[a-f0-9]{64}$/.test(args[3]), 'Expected the complete lowercase review ID.');
    validateRoot(datadir);
  }
  if (command === 'backup-set') {
    validateRoot(datadir);
    checkDestination(args[0]);
    check(!args[0].startsWith(datadir+'/'), 'Keep the backup set outside the running data directory.');
    const flags=parsed.tokens.filter(t=>t.kind==='option').map(t=>t.name);
    check(flags.length===new Set(flags).size, 'Duplicate backup option.');
  }
  if (command === 'request' || command === 'requests') {
    validateRoot(datadir);
    if (command === 'request') {
      args[0] = requestAmount(args[0]);
      checkDestination(args[1]);
    }
  }
  if (command === 'backup' || command === 'restore') {
    check(local(args[0]) && !/[\\/]$/.test(args[0]), 'Specify a local backup filename.');
    args[0] = resolve(args[0]);
    const file = lstatSync(args[0], {throwIfNoEntry:false});
    if (command === 'backup') check(!file, 'Choose a new backup file. Existing paths are refused.');
    else check(file?.isFile(), 'Restore requires a regular local backup file.');
  }
  if (['mine','preview','send','review','pay'].includes(command)) {
    check(ADDRESS.test(args[0]), 'Expected a qbcrt1z lab address.');
  }
  if (command === 'mine') {
    check(/^[1-9]\d{0,2}$/.test(args[1]) && +args[1] <= 101, 'Mine 1 to 101 blocks per command.');
    args[1] = Number(args[1]);
  }
  if (['preview','send','review','pay'].includes(command)) {
    const [,amount,rate] = args;
    const parts = /^(0|[1-9]\d{0,7})(?:\.(\d{1,8}))?$/.exec(amount);
    check(parts, 'Use decimal QBIT with at most 8 fractional digits.');
    const sats = BigInt(parts[1] + (parts[2] ?? '').padEnd(8,'0'));
    check(sats > 0n && sats <= 21_000_000n * 100_000_000n, 'Amount out of range.');
    check(/^[1-9]\d{0,9}$/.test(rate) && +rate <= 2_147_483_647, 'Use a positive 32-bit integer in sat/vB.');
    args[2] = Number(rate); // Keep the coin amount as exact decimal text.
  }
  return {datadir,port:Number(rpcport),command,name,args};
}

async function passphrase(create) {
  const {stdin,stderr} = process;
  let secret = '';
  if (stdin.isTTY) {
    // Readline manages raw mode and editing. Discard all terminal echo and history.
    const sink = new Writable({write(_data,_encoding,done) { done(); }});
    const rl = createInterface({input:stdin,output:sink,terminal:true,historySize:0});
    const abort = new AbortController();
    rl.on('SIGINT', () => abort.abort());
    rl.on('close', () => abort.abort());
    const ask = async prompt => {
      stderr.write(prompt);
      try { return await rl.question('', {signal:abort.signal}); }
      catch { throw new CliError('Passphrase entry cancelled.'); }
      finally { stderr.write('\n'); }
    };
    try {
      secret = await ask('Wallet passphrase (hidden): ');
      if (create) check(secret === await ask('Repeat passphrase: '), 'Passphrases differ.');
    } finally { rl.close(); }
  } else {
    const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
    for await (const chunk of stdin) {
      secret += decoder.decode(chunk,{stream:true});
      check(secret.length <= 4098, 'Passphrase too long.');
    }
    secret = (secret + decoder.decode()).replace(/\r?\n$/, '');
  }
  check(secret.length > 0 && secret.length <= 4096 && !controls.test(secret), 'Enter one nonempty passphrase line.');
  return secret;
}

function client({datadir,port}) {
  check(!['http','https','net','http2'].some(s=>debuglog(s).enabled) &&
    process.env.NODE_USE_ENV_PROXY!=='1' && ![process.env.NODE_OPTIONS,...process.execArgv]
      .some(s=>/--use[-_]env[-_]proxy/.test(s)), 'Disable network diagnostics and environment proxy mode.');
  const file = join(datadir,'regtest','.cookie');
  const stat = lstatSync(file,{throwIfNoEntry:false});
  check(stat?.isFile() && stat.size < 128, 'Missing lab cookie. Check --datadir and start qbitd-lab first.');
  const auth = readFileSync(file,'utf8').trim();
  check(/^__cookie__:[a-f0-9]{64}$/.test(auth), 'Invalid lab cookie.');
  let sequence = 0;
  return path => async (method,...params) => {
    const id = ++sequence;
    const body = JSON.stringify({jsonrpc:'2.0',id,method,params});
    // A fresh direct HTTP connection, no environment proxy, redirects or retries.
    const reply = await new Promise((accept,reject) => {
      const fail = () => reject(new CliError(`${method} failed. Check the local node before retrying.`));
      const req = request({
        hostname:'127.0.0.1',family:4,port,path,method:'POST',auth,agent:false,
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(method === 'restorewallet' ? 300_000 : 30_000),
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('error',fail);
        res.on('data',chunk => {
          text += chunk;
          if (text.length > 1_048_576) res.destroy(new Error());
        });
        res.on('end',() => {
          if (res.statusCode !== 200) return fail();
          try { accept(JSON.parse(text)); } catch { fail(); }
        });
      });
      req.on('error',fail);
      req.end(body);
    });
    check(reply?.id === id && reply.jsonrpc === '2.0');
    if (Number.isInteger(reply.error?.code)) {
      const code = reply.error.code;
      const hint = ({'-14':' Check the passphrase.','-18':' Load the wallet first.','-6':' Check spendable funds.'})[code] ?? '';
      throw new CliError(`${method} failed (RPC ${code}).${hint}`);
    }
    check(!reply.error && Object.hasOwn(reply,'result'));
    return reply.result;
  };
}

async function verifyLab(rpc,review=false) {
  const reason = 'Refusing this node. Use a disconnected qbitd-lab on regtest.';
  check((await rpc('getblockchaininfo'))?.chain === 'regtest',reason);
  const network = await rpc('getnetworkinfo');
  check(network?.networkactive === false && network.connections === 0,reason);
  check(await rpc('getblockhash',0) === GENESIS,reason);
  for (const method of ['getnewqbitaddress','getqbitbalance',review?'reviewqbit':'sendqbit']) {
    const help = await rpc('help',method);
    check(typeof help === 'string' && help.split(/\s/,1)[0] === method,reason);
  }
}

async function unlocked(wallet,operation,beforeUnlock) {
  const secret = await passphrase(false);
  if (beforeUnlock) await beforeUnlock();
  // Allow an in-flight request and the final relock to finish on interruption.
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',interrupt);
  try {
    await wallet('walletpassphrase',secret,30);
    check(!interrupted, 'Operation cancelled.');
    return await operation();
  } finally {
    try { await wallet('walletlock'); }
    catch { throw new CliError('Could not confirm relock. Check wallet and payment status before retrying.'); }
    finally {
      process.off('SIGINT',interrupt);
      process.off('SIGTERM',interrupt);
    }
  }
}

async function main() {
  const opts = options();
  if (!opts) return console.log(HELP);
  const {command,name,args} = opts;
  const connect = client(opts);
  const rpc = connect('/');
  const reviewed=command==='review' || command==='pay';
  await verifyLab(rpc,reviewed);
  if (command === 'create') check((await rpc('createwallet',name,false,true,await passphrase(true)))?.name === name);
  if (command === 'load') check((await rpc('loadwallet',name))?.name === name);
  if (command === 'restore') check((await rpc('restorewallet',name,args[0]))?.name === name);

  const wallet = connect('/wallet/'+encodeURIComponent(name));
  const info = await wallet('getwalletinfo');
  check(info?.walletname === name && info.descriptors === true && info.blank === true &&
    info.private_keys_enabled === true && info.unlocked_until === 0,
    'Expected a locked, encrypted blank descriptor wallet created for this lab.');

  if (reviewed) {
    const inspect=async()=>{
      try { return await readPaymentReview(rpc,wallet,opts); }
      catch { throw new CliError('Payment review unavailable or stale. Check the locked wallet and run review again.'); }
    };
    const prior=await inspect();
    if (command==='review') return prior;
    check(prior.review_id===args[3],'Payment review changed. Run review again before paying.');
    // Passphrase entry can take arbitrarily long. Repeat every check while
    // still locked. Core also checks the approval under the wallet lock.
    return unlocked(wallet,async()=>{
      try {
        const paid=await wallet('reviewqbit',...args);
        check(isDeepStrictEqual(paid,{...prior,sent:true}));
        return paid;
      } catch {
        throw new CliError('Payment status uncertain. Inspect wallet history and the mempool before any retry.');
      }
    },async()=>{
      await verifyLab(rpc,true);
      check(isDeepStrictEqual(prior,await inspect()),'Payment review changed. Run review again before paying.');
    });
  }
  // Only return known public fields. Do not echo RPC payloads or exception messages.
  if (command === 'backup-set') {
    try {
      const {fingerprint,requests,reservations}=await createSet(wallet,opts.datadir,args[0]);
      return {fingerprint,requests:requests.length,reservations:reservations.length};
    } catch {
      throw new CliError('Backup set not verified. Keep existing files, check reservations and use a fresh destination.');
    }
  }
  if (command === 'backup') {
    await wallet('backupwallet',args[0]);
    return {name,backup:args[0]};
  }
  if (command === 'balance') {
    const {spendable,unconfirmed,immature,locked,reserve,wallet_locked} = await wallet('getqbitbalance');
    check([spendable,unconfirmed,immature,locked].every(Number.isFinite));
    check(Number.isSafeInteger(reserve) && typeof wallet_locked === 'boolean');
    return {spendable,unconfirmed,immature,locked,reserve,wallet_locked};
  }
  // Check even unused keys in a restored wallet before it can issue a
  // destination or select one for change. Keep unmanaged legacy labs usable.
  if (['new','preview','send'].includes(command)) {
    const root=resolve(opts.datadir);
    if (lstatSync(join(root,'qbit-requests'),{throwIfNoEntry:false}) ||
        (await wallet('listlabels')).some(reservedLabel)) {
      try { await readRequests(wallet,root); }
      catch { throw new CliError('Cannot verify reservations. Check the latest wallet backup and request directory.'); }
    }
  }
  if (command === 'requests') return {requests:await readRequests(wallet,opts.datadir)};
  if (command === 'request') {
    const [expectedSats,file] = args;
    await readRequests(wallet,opts.datadir);
    try {
      const record = await unlocked(wallet,()=>newRequest(wallet,opts.datadir,expectedSats));
      await saveBackup(wallet,file);
      const records = await readRequests(wallet,opts.datadir);
      check(records.some(r=>r.id===record.id && r.address===record.address && r.expectedSats===expectedSats));
      return record;
    } catch {
      throw new CliError('Request not released. Check the wallet lock, reservations and backup before retrying. Never share an unverified address.');
    }
  }
  if (command === 'new') {
    const address = await unlocked(wallet,() => wallet('getnewqbitaddress',...args));
    check(typeof address === 'string' && ADDRESS.test(address));
    const root=resolve(opts.datadir);
    if (lstatSync(join(root,'qbit-requests'),{throwIfNoEntry:false}))
      check(!lookup(root,address),'Restored a reserved address. Use the latest wallet backup.');
    return {address};
  }
  if (command === 'mine') {
    const [address,blocks] = args;
    const target = await wallet('getaddressinfo',address);
    check(target?.ismine === true && /^5220[0-9a-f]{64}$/.test(target.scriptPubKey),
      'Mine only to a QBIT address owned by this wallet.');
    const hashes = await rpc('generatetoaddress',blocks,address);
    await rpc('syncwithvalidationinterfacequeue');
    const height = await rpc('getblockcount');
    check(Array.isArray(hashes) && hashes.length === blocks && Number.isSafeInteger(height));
    return {height,blocks};
  }
  if (command === 'preview' || command === 'send') {
    const address = await rpc('validateaddress',args[0]);
    check(address?.isvalid === true && /^5220[0-9a-f]{64}$/.test(address.scriptPubKey), 'Invalid QBIT lab recipient.');
    const preview = command === 'preview';
    const {sent,txid,inputs,vsize,fee,change} = await unlocked(wallet,() => wallet('sendqbit',...args,preview));
    check(sent === !preview && [inputs,vsize,fee,change].every(Number.isFinite) &&
      (preview || (typeof txid === 'string' && /^[0-9a-f]{64}$/.test(txid))));
    return {sent,txid:preview ? undefined : txid,inputs,vsize,fee,change};
  }
  return {name,locked:true};
}

if (import.meta.main) {
  try {
    const result = await main();
    if (result) console.log(JSON.stringify(result,null,2));
  } catch (error) {
    console.error(error instanceof CliError ? error.message : 'Wallet request failed. Check local files and node status.');
    process.exitCode = 1;
  }
}
