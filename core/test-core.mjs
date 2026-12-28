// Isolated Bitcoin Core integration check. Run explicitly with the QBIT binary.
// Keys exist only in this process. All RPC calls use a fresh local data directory.
import assert from 'node:assert/strict';
import { keyPathScript, signPayment } from './keypath.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const SATOSHIS = 100_000_000;
const SUBSIDY = 50 * SATOSHIS;
const FEE = 10_000;
const DOMAIN = Buffer.from('Qbit/ML-DSA-65/v1\0', 'ascii');
const LAB_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const MAIN_GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const sha = data => createHash('sha256').update(data).digest();
const cat = (...fields) => Buffer.concat(fields);
const byte = n => Buffer.from([n]);

function u32(n) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(n);
  return buf;
}

function amount(n) {
  assert.ok(Number.isSafeInteger(n) && n >= 0);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(n));
  return buf;
}

// Only the small scripts and witness items used by this test are serialized.
function vector(data) {
  if (data.length < 253) return cat(byte(data.length), data);
  const size = Buffer.alloc(3);
  size.writeUInt8(253);
  size.writeUInt16LE(data.length, 1);
  return cat(size, data);
}

function wallet() {
  const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
  const der = publicKey.export({ type:'spki', format:'der' });
  const prefix = Buffer.from('308207b2300b0609608648016503040312038207a100','hex');
  assert.deepEqual(der.subarray(0, prefix.length),prefix);
  const raw = der.subarray(prefix.length);
  assert.equal(raw.length,1952);
  return { privateKey, publicKey, raw, script:cat(Buffer.from([0x52,32]),sha(raw)) };
}

// A one-input, two-output fixture. BIP341 SIGHASH_DEFAULT and SIGHASH_ALL, key path,
// no annex. The v2 witness carries [ML-DSA signature, raw ML-DSA public key].
function payment(txid, payer, recipient) {
  const version = u32(2);
  const locktime = u32(0);
  const outpoint = cat(Buffer.from(txid,'hex').reverse(),u32(0));
  const sequence = u32(0xfffffffd);
  const pay = 12 * SATOSHIS;
  const change = SUBSIDY - FEE - pay;
  const outputs = (value = pay) => cat(amount(value),vector(recipient.script),amount(change),vector(payer.script));
  const tag = sha('TapSighash');
  const digest = hashType => sha(cat(tag,tag,byte(0),byte(hashType),version,locktime,
    sha(outpoint),sha(amount(SUBSIDY)),sha(vector(payer.script)),sha(sequence),sha(outputs()),byte(0),u32(0)));
  const sighash = digest(0);
  const message = cat(DOMAIN,sighash);
  const signed = sign(null,message,payer.privateKey);
  const signedAll = cat(sign(null,cat(DOMAIN,digest(1)),payer.privateKey),byte(1));
  assert.equal(signed.length,3309);
  assert.ok(verify(null,message,payer.publicKey,signed));
  const serialize = (witness, value) => {
    const body = cat(byte(1),outpoint,byte(0),sequence,byte(2),outputs(value));
    if (!witness.length) return cat(version,body,locktime).toString('hex');
    return cat(version,byte(0),byte(1),body,
      byte(witness.length),...witness.map(vector),locktime).toString('hex');
  };

  const wrong = Buffer.from(signed);
  wrong[0] ^= 1;
  return {
    pay, change, hex:serialize([signed,payer.raw]), all:serialize([signedAll,payer.raw]),
    invalid: {
      missingWitness: serialize([]),
      emptySignature: serialize([Buffer.alloc(0),payer.raw]),
      changedSignature: serialize([wrong,payer.raw]),
      truncatedSignature: serialize([signed.subarray(1),payer.raw]),
      wrongKey: serialize([sign(null,message,recipient.privateKey),recipient.raw]),
      changedAmount: serialize([signed,payer.raw],pay-1),
      extraWitnessItem: serialize([signed,payer.raw,byte(0)]),
      missingDomain: serialize([sign(null,sighash,payer.privateKey),payer.raw]),
      explicitDefault: serialize([cat(signed,byte(0)),payer.raw]),
      unknownHashType: serialize([cat(signed,byte(4)),payer.raw]),
    },
  };
}

// Keep these options even for intentionally rejected launches. No peer discovery,
// outbound connections, saved settings or host configuration are needed.
const ISOLATION = [
  '-noconf','-nosettings','-connect=0','-dns=0','-dnsseed=0','-fixedseeds=0',
  '-discover=0','-listenonion=0','-printtoconsole=0','-rpcbind=127.0.0.1','-rpcallowip=127.0.0.1',
];
function isolatedProcess(dir) {
  return {cwd:dir, env:{...process.env, HOME:dir, XDG_CONFIG_HOME:dir, XDG_DATA_HOME:dir}};
}

function checkStartupGuards(binary) {
  const cases = {
    mainnet: {chain:'-chain=main'},
    missingNetworkFlag: {network:null},
    activeNetwork: {network:'-networkactive=1'},
    missingListenFlag: {listen:null},
    missingDataDir: {data:null},
    blankDataDir: {data:'-datadir='},
    nonstandardPolicy: {policy:'-acceptnonstdtxn=1'},
    activationOverride: {override:'-testactivationheight=segwit@165'},
    versionBitsOverride: {override:'-vbparams=testdummy:0:999999999999'},
  };
  for (const [name,override] of Object.entries(cases)) {
    const dir = mkdtempSync(join(tmpdir(),'qbit-reject-'));
    try {
      const flags = {
        chain:'-regtest', data:'-datadir='+dir, network:'-networkactive=0', listen:'-listen=0',
        policy:'-acceptnonstdtxn=0', ...override,
      };
      // The only check which omits -listen=0 still binds exclusively to loopback.
      if (!flags.listen) flags.bind = '-bind=127.0.0.1';
      const child = spawnSync(binary,[...ISOLATION,...Object.values(flags).filter(Boolean)],{
        ...isolatedProcess(dir), timeout:10_000, killSignal:'SIGKILL', encoding:'utf8',
      });
      if (child.error) throw child.error;
      assert.equal(child.status,1,name+' must fail at startup');
      assert.ok(child.stderr.includes('Qbit lab requires'),name+' must fail the QBIT startup guard');
      if ('data' in override) assert.deepEqual(readdirSync(dir),[],'No fallback data directory may be created');
    } finally {
      rmSync(dir,{recursive:true,force:true});
    }
  }
  return Object.keys(cases);
}

async function portNumber() {
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function start(binary, dataDir) {
  const port = await portNumber();
  const cookie = join(dataDir,'regtest','.cookie');
  const daemon = spawn(binary, [
    ...ISOLATION,'-regtest','-server','-networkactive=0','-listen=0','-checkblockindex=0','-acceptnonstdtxn=0',
    '-datadir='+dataDir,'-rpcport='+port,'-rpccookiefile='+cookie,
  ],{...isolatedProcess(dataDir),stdio:['ignore','ignore','pipe']});
  let diagnostic = '';
  daemon.stderr.setEncoding('utf8').on('data',line=>{diagnostic=(diagnostic+line).slice(-2048);});
  let terminationSignal;
  const exited = new Promise(resolve => daemon.once('close',(code,signal)=>{
    terminationSignal = signal;
    resolve(code);
  }));
  const alive = () => daemon.exitCode===null && daemon.signalCode===null;
  let id = 0;
  const rpc = (method,...params) => call('/',method,params);
  rpc.wallet = name => (method,...params) => call('/wallet/'+encodeURIComponent(name),method,params);
  async function call(path,method,params) {
    const auth = readFileSync(cookie,'utf8').trim();
    const requestId = ++id;
    const response = await fetch('http://127.0.0.1:'+port+path,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(45_000),
      headers:{Authorization:'Basic '+Buffer.from(auth).toString('base64'),'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:requestId,method,params}),
    });
    const result = await response.json();
    if (result.error) throw Object.assign(new Error(method+': '+result.error.message),{code:result.error.code});
    assert.ok(response.ok);
    assert.equal(result.id,requestId);
    return result.result;
  }
  async function killForTest() {
    assert.ok(alive() && daemon.kill('SIGKILL'));
    assert.equal(await exited,null);
    assert.equal(terminationSignal,'SIGKILL');
  }
  async function shutdown() {
    if (alive()) {
      try { await rpc('stop'); }
      catch { daemon.kill('SIGTERM'); }
    }
    const timeout = setTimeout(()=>daemon.kill('SIGKILL'),15_000);
    try { return await exited; }
    finally { clearTimeout(timeout); }
  }
  try {
    await once(daemon,'spawn');
    const deadline = Date.now()+60_000;
    while (alive() && Date.now()<deadline) {
      try {
        assert.equal(await rpc('setnetworkactive',true),false,'P2P must stay disabled even by RPC');
        const network = await rpc('getnetworkinfo');
        assert.equal(network.networkactive,false);
        assert.equal(network.connections,0);
        assert.equal((await rpc('getblockchaininfo')).chain,'regtest');
        return {rpc, shutdown, killForTest, port, version:network.version};
      } catch(e) {
        if (e.code!==-28 && e.code!=='ENOENT' && e.cause?.code!=='ECONNREFUSED') throw e;
        await delay(100);
      }
    }
    throw new Error('Regtest node did not start. '+diagnostic.replace(/__cookie__:[^\s]+/g,'[redacted]'));
  } catch(e) {
    await shutdown();
    throw e;
  }
}

async function genesisHeader(rpc,hash,bits) {
  assert.equal(await rpc('getblockcount'),0);
  assert.equal(await rpc('getbestblockhash'),hash);
  const header = await rpc('getblockheader',hash);
  assert.equal(header.height,0);
  assert.equal(header.bits,bits);
  return header;
}

async function exercise(rpc) {
  const genesis = await genesisHeader(rpc,LAB_GENESIS,'207fffff');
  // Keep block 2,015 well inside one quarter of Bitcoin's two-week window.
  await rpc('setmocktime',genesis.time+600);
  const payer = wallet();
  const recipient = wallet();
  const {address} = await rpc('decodescript',payer.script.toString('hex'));
  assert.match(address,/^qbcrt1z/,'Expected the private QBIT regtest address prefix');
  const generate = n => rpc('generatetoaddress',n,address);
  const inspect = async tx => (await rpc('testmempoolaccept',[tx]))[0];
  const [first] = await generate(1);
  const block1 = await rpc('getblock',first,2);
  assert.equal(block1.time,genesis.time+600);
  const reward = block1.tx[0];
  assert.equal(reward.vout[0].scriptPubKey.hex,payer.script.toString('hex'));
  assert.equal(reward.vout[0].value,50);
  assert.equal((await rpc('getblockheader',first,false)).length,160);
  const paymentTx = payment(reward.txid,payer,recipient);
  const {hex,pay,change,invalid} = paymentTx;
  const decoded = await rpc('decoderawtransaction',hex);
  assert.equal(decoded.vin[0].txid,reward.txid);
  assert.equal(decoded.vin[0].vout,0);
  assert.equal(decoded.vout[0].scriptPubKey.hex,recipient.script.toString('hex'));
  assert.equal(decoded.vout[1].scriptPubKey.hex,payer.script.toString('hex'));
  assert.notEqual(decoded.hash,decoded.txid);
  assert.equal(decoded.weight,5818);
  assert.equal(decoded.vsize,1455);
  await generate(98);
  assert.equal((await rpc('gettxout',reward.txid,0)).confirmations,99);
  const early = await inspect(hex);
  assert.equal(early.allowed,false);
  assert.equal(early['reject-reason'],'bad-txns-premature-spend-of-coinbase');
  await assert.rejects(rpc('generateblock',address,[hex],false),
    e => e.code===-25 && e.message.includes('bad-txns-premature-spend-of-coinbase'));
  await generate(1);
  assert.equal((await rpc('gettxout',reward.txid,0)).confirmations,100);
  for (const [name,tx] of Object.entries(invalid)) {
    const verdict = await inspect(tx);
    assert.equal(verdict.allowed,false,name+' must fail mempool checks');
    // Exercise consensus via the candidate block path, independently of relay policy.
    await assert.rejects(rpc('generateblock',address,[tx],false),
      e => e.code===-25 && e.message.includes('block-script-verify-flag-failed'),name+' must fail block validation');
  }
  const all = await inspect(paymentTx.all);
  assert.equal(all.allowed,true,all['reject-details'] || all['reject-reason']);
  assert.equal(all.txid,decoded.txid);
  assert.notEqual(all.wtxid,decoded.hash);
  await rpc('generateblock',address,[paymentTx.all],false);
  assert.equal(await rpc('getblockcount'),100);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  const ok = await inspect(hex);
  assert.equal(ok.allowed,true,ok['reject-details'] || ok['reject-reason']);
  assert.equal(ok.fees.base,FEE/SATOSHIS);
  const txid = await rpc('sendrawtransaction',hex);
  assert.equal(txid,decoded.txid);
  assert.deepEqual(await rpc('getrawmempool'),[txid]);
  const [confirmed] = await generate(1);
  const block = await rpc('getblock',confirmed,2);
  assert.equal(block.height,101);
  assert.equal(block.tx[1].txid,txid);
  assert.equal(block.tx[0].vout[0].value,(SUBSIDY+FEE)/SATOSHIS);
  assert.equal((await rpc('getblockstats',confirmed,['totalfee'])).totalfee,FEE);
  assert.equal(await rpc('gettxout',reward.txid,0),null);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  assert.equal((await rpc('gettxout',txid,0)).value,pay/SATOSHIS);
  assert.equal((await rpc('gettxout',txid,1)).value,change/SATOSHIS);
  // Spend both payment and change with independent keys. Relative sequence 1
  // and absolute locktime 101 first permit this transaction in block 102.
  const sink = wallet();
  const joined = signPayment({
    inputs:[recipient,payer].map((key,vout) => ({
      txid,vout,privateKey:key.privateKey,sequence:1,
      amountSats:BigInt(vout === 0 ? pay : change),
      scriptPubKey:Buffer.from(block.tx[1].vout[vout].scriptPubKey.hex,'hex'),
    })),
    outputs:[
      {amountSats:BigInt(20 * SATOSHIS),scriptPubKey:keyPathScript(sink.publicKey)},
      {amountSats:BigInt(30 * SATOSHIS - FEE * 2),scriptPubKey:keyPathScript(payer.publicKey)},
    ],
    feeSats:BigInt(FEE), lockTime:101,
  });
  const combined = await inspect(joined);
  assert.equal(combined.allowed,true,combined['reject-details'] || combined['reject-reason']);
  const combinedId = await rpc('sendrawtransaction',joined);
  const [second] = await generate(1);
  const secondBlock = await rpc('getblock',second,2);
  assert.equal(secondBlock.height,102);
  assert.equal(secondBlock.tx[1].txid,combinedId);
  assert.equal(secondBlock.tx[1].vin.length,2);
  assert.equal(secondBlock.tx[1].locktime,101);
  assert.equal((await rpc('getblockstats',second,['totalfee'])).totalfee,FEE);
  for (const vout of [0,1]) assert.equal(await rpc('gettxout',txid,vout),null);
  const received = await rpc('gettxout',combinedId,0);
  assert.equal(received.value,20);
  assert.equal(received.scriptPubKey.hex,sink.script.toString('hex'));
  assert.equal((await rpc('gettxout',combinedId,1)).value,(30 * SATOSHIS - FEE * 2)/SATOSHIS);
  const shallow = await disconnectAndRestore(rpc,{
    tip:second,rewardId:reward.txid,txid,combinedId,
  });
  await generate(48);
  const stats = await rpc('getblockstats',150,['subsidy']);
  assert.equal(stats.subsidy,SUBSIDY,'Stock regtest would halve at 150. QBIT follows the mainnet interval.');
  assert.equal(await rpc('getblockcount'),150);
  return {
    txid, combinedId, shallow, rewardId:reward.txid, tip:await rpc('getbestblockhash'), address, genesis, invalidCases:Object.keys(invalid),
    weight:decoded.weight, vsize:decoded.vsize, subsidyAt150:stats.subsidy,
  };
}

// A local RPC disconnect and reactivation exercise. The second transaction
// requires a confirmed parent and cannot immediately return to the mempool.
async function disconnectAndRestore(rpc,{tip,rewardId,txid,combinedId}) {
  const top = await rpc('getblockcount');
  const disconnected = top - 100;
  // Chainstate::InvalidateBlock only re-adds transactions in the first
  // ten disconnected blocks. The parent is in the last block disconnected.
  const requeue = disconnected <= 10;
  const block = await rpc('getblockhash',101);
  await rpc('invalidateblock',block);
  assert.equal(await rpc('getblockcount'),100);
  assert.equal((await rpc('gettxout',rewardId,0,false)).confirmations,100);
  assert.equal(await rpc('gettxout',txid,0,false),null);
  assert.equal(await rpc('gettxout',combinedId,0,false),null);
  assert.deepEqual(await rpc('getrawmempool'),requeue ? [txid] : []);
  assert.equal((await rpc('gettxout',rewardId,0,true)) === null,requeue);
  await rpc('reconsiderblock',block);
  assert.equal(await rpc('getblockcount'),top);
  assert.equal(await rpc('getbestblockhash'),tip);
  assert.deepEqual(await rpc('getrawmempool'),[]);
  assert.equal(await rpc('gettxout',rewardId,0,false),null);
  assert.equal(await rpc('gettxout',txid,0,false),null);
  assert.equal((await rpc('gettxout',combinedId,0,false)).confirmations,top-101);
  return {disconnected,rollbackHeight:100,parentRequeued:requeue,childRequeued:false,restoredHeight:top,originalTip:true};
}

async function retarget(rpc,{tip,address,genesis}) {
  const restart = await rpc('getblockheader',tip);
  assert.equal(restart.height,150);
  await rpc('setmocktime',restart.time+600);
  const blocks = await rpc('generatetoaddress',2016-restart.height,address);
  assert.equal(blocks.length,2016-restart.height);
  const before = await rpc('getblockheader',blocks.at(-2));
  const after = await rpc('getblockheader',blocks.at(-1));
  const elapsed = before.time-genesis.time;
  assert.equal(before.height,2015);
  assert.equal(before.bits,'207fffff');
  assert.ok(elapsed>0 && elapsed<302_400,'The measured timespan must trigger the quarter-timespan clamp');
  assert.equal(after.height,2016);
  assert.equal(after.previousblockhash,before.hash);
  assert.equal(after.bits,'201fffff');
  assert.equal(await rpc('getbestblockhash'),after.hash);
  assert.equal(await rpc('verifychain',4,0),true);
  return {height:after.height, previousBits:before.bits, bits:after.bits, mockElapsedSeconds:elapsed, clampedSeconds:302_400};
}

async function checkReference(binary) {
  const rejectedStartupOptions = checkStartupGuards(binary);
  const dir = mkdtempSync(join(tmpdir(),'qbit-reference-'));
  let node;
  try {
    node = await start(binary,dir);
    const genesis = await genesisHeader(node.rpc,MAIN_GENESIS,'1d00ffff');
    assert.equal(await node.rpc('verifychain',4,0),true);
    assert.equal(await node.rpc('getblockcount'),0);
    const version = node.version;
    assert.equal(await node.shutdown(),0);
    node = null;
    return {
      network:'private regtest', coreVersion:version, genesis:genesis.hash, bits:genesis.bits,
      height:0, p2p:false, networkReactivation:false, verifyChainLevel4:true, rejectedStartupOptions,
    };
  } finally {
    if (node) await node.shutdown();
    rmSync(dir,{recursive:true,force:true});
  }
}

async function run(binary,referenceBinary) {
  const rejectedStartupOptions = checkStartupGuards(binary);
  const reference = referenceBinary ? await checkReference(referenceBinary) : undefined;
  const dir = mkdtempSync(join(tmpdir(),'qbit-core-'));
  let node;
  try {
    node = await start(binary,dir);
    const result = await exercise(node.rpc);
    assert.equal(await node.shutdown(),0);
    node = await start(binary,dir);
    assert.equal(await node.rpc('getbestblockhash'),result.tip);
    assert.equal(await node.rpc('gettxout',result.txid,0),null);
    assert.equal((await node.rpc('gettxout',result.combinedId,0)).confirmations,49);
    assert.equal(await node.rpc('verifychain',4,0),true);
    const rollback = [result.shallow,await disconnectAndRestore(node.rpc,result)];
    const difficultyAdjustment = await retarget(node.rpc,result);
    const version = node.version;
    assert.equal(await node.shutdown(),0);
    node = null;
    console.log(JSON.stringify({
      network:'private regtest', coreVersion:version, p2p:false, standardPolicy:true,
      networkReactivation:false, rejectedStartupOptions,
      headerBytes:80, signatureBytes:3309, publicKeyBytes:1952,
      immatureAt99:'rejected', matureAt100:'accepted',
      acceptedHashTypes:['SIGHASH_DEFAULT','SIGHASH_ALL'],
      rejectedByMempoolAndBlock:result.invalidCases, confirmedAt:101,
      feeSatoshis:FEE, txWeight:result.weight, txVsize:result.vsize,
      jointSpend:{keys:2,inputs:2,outputs:2,feeSatoshis:FEE,lockTime:101,relativeBlocks:1,confirmedAt:102},
      subsidyAt150Satoshis:result.subsidyAt150, heightAfterRestart:150, verifyChainLevel4:true,
      rollback, difficultyAdjustment, reference,
    },null,2));
  } finally {
    if (node) await node.shutdown();
    rmSync(dir,{recursive:true,force:true});
  }
}

// Node's automatic test discovery also matches this file. It must never
// launch a separate daemon without an explicit path in a direct invocation.
if (process.env.NODE_TEST_CONTEXT || process.execArgv.includes('--test')) {
  const { test } = await import('node:test');
  test('Offline Core fixture encodes one input and two outputs with an ML-DSA-65 witness', () => {
    const payer = wallet();
    const tx = payment('db'.repeat(32),payer,wallet());
    const raw = Buffer.from(tx.hex,'hex');
    assert.equal(tx.pay + tx.change + FEE,SUBSIDY);
    assert.equal(raw.subarray(0,7).toString('hex'),'02000000000101');
    assert.equal(raw[48],2);
    // Version, marker/flag, input count, input, output count, two 43-byte outputs.
    const witness = raw.subarray(4+2+1+41+1+86,-4);
    assert.equal(witness.subarray(0,4).toString('hex'),'02fded0c');
    assert.equal(witness.subarray(3313,3316).toString('hex'),'fda007');
    assert.deepEqual(witness.subarray(3316),payer.raw);
    const strippedSize = raw.length - 2 - witness.length;
    assert.equal(strippedSize,137);
    assert.equal(tx.invalid.missingWitness,cat(raw.subarray(0,4),raw.subarray(6,135),raw.subarray(-4)).toString('hex'));
    assert.equal(strippedSize*3 + raw.length,5818);
  });
} else if (import.meta.main) {
  if (![3,4].includes(process.argv.length)) {
    throw new Error('Usage: node core/test-core.mjs /path/to/qbitd-lab [/path/to/qbitd-reference]');
  }
  await run(resolve(process.argv[2]),process.argv[3] && resolve(process.argv[3]));
}
