// Replay the receiver observations against both the wallet-free miner's
// explorer and verified ledger snapshots. No wallet or network is needed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file=path=>new URL('../'+path,import.meta.url);
const sha=path=>createHash('sha256').update(readFileSync(file(path))).digest('hex');
const read=path=>JSON.parse(readFileSync(file(path)));
const daemon=read('evidence/v0.9/guard.json').daemonSHA256;
const genesis='0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts={A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const common=['lab/cluster.py','lab/accept.py','lab/partition.py','lab/partition-guest.mjs',
  'lab/receive.py','lab/receive-guest.mjs','wallet/receive.mjs',
  'lab/wallet-observe-guest.mjs','wallet/snapshot.mjs',
  'lab/explorer-guest.mjs','native/index.mjs','link.mjs','core/wire-links.mjs',
  'core/p2p-node.mjs','core/qbit-p2p-32.1.patch','core/reannounce.mjs'];
const guests=['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];
const hex=/^[a-f0-9]{64}$/;
const amount=700_000_000;
// Backup contents and even their digests stay on C. Reject extensions to the
// event envelope so an unexpected field cannot silently enter this fixture.
const publicFields=new Set([
  'id','event','node','core','ip','kernel','offline','peers','endpoint','boot','channels','networkactive',
  'connections','txReceivedBytes','txSentBytes','chainwork','height','tip','pending','txid','signedDigest',
  'recipient','feeSats','vsize','vout','creditedOnChain','utxoHash','verified','replacement','daemonStopped',
  'balance','index','wallet','walletCount','walletLocked','owned','backupCreated','originalUnloaded',
  'previousDaemonStopped','backupUnchanged','restoredIntoNewWallet','restored',
]);
const natural=v=>Number.isSafeInteger(v) && v>=0;

export function verifyReceive(run,vm) {
  assert.equal(run.result,'pass');
  assert.ok(Date.parse(run.started_utc)<Date.parse(run.completed_utc));
  assert.match(daemon,hex);
  assert.equal(run.daemon_sha256,daemon);
  const paths=vm?[...common,...guests]:common;
  assert.deepEqual(run.source_sha256,Object.fromEntries(paths.map(path=>[path,sha(path)])));
  assert.equal(vm?run.all_guests_powered_off:run.clean_shutdown,true);
  assert.equal(run.topology,vm?'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
    :'Three local processes, native loopback P2P');
  const boots={}, tips=new Map([[0,genesis]]), ledgers=new Map();
  let pos=0, replacement, vout, restored=false, updated=0;
  function take(id,event,height,pending,links) {
    const row=run.events[pos++];
    assert.ok(row,'Missing '+id+' '+event);
    assert.ok(Object.keys(row).every(k=>publicFields.has(k)),'Unexpected event field');
    assert.deepEqual([row.id,row.event,row.height,row.pending],[id,event,height,pending]);
    assert.match(row.tip,hex);
    if (!tips.has(height)) tips.set(height,row.tip);
    assert.equal(row.tip,tips.get(height));
    assert.equal(row.chainwork,(2*(height+1)).toString(16).padStart(64,'0'));
    assert.equal(row.networkactive,links!=='' || id==='B');
    if (links!==undefined) {
      assert.equal(row.connections,links.length);
      if (vm) assert.deepEqual(row.channels,[...links].map(k=>hosts[k]));
    }
    if (id==='B') assert.equal(row.walletCount,0);
    else assert.equal(row.walletLocked,true);
    if (event==='ready') {
      assert.equal(row.core,320100);
      assert.match(row.node,/^v24\./);
      if (vm) {
        assert.match(row.boot,/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
        boots[id]=row.boot;
        assert.equal(row.ip,hosts[id]);
        assert.deepEqual(row.peers,Object.values(hosts).filter(ip=>ip!==row.ip));
        assert.equal(row.offline,false);
      } else assert.ok(Number.isInteger(row.endpoint) && row.endpoint>0 && row.endpoint<=65535);
    }
    if (vm) assert.equal(row.boot,boots[id]);
    if (event==='halt') assert.equal(row.daemonStopped,true);
    if (event==='restore') restored=true;
    const observed=event.startsWith('audit ') || event==='restore' || event==='backup';
    if (id==='C') {
      assert.equal(row.restored,restored);
      if (observed) {
        assert.equal(row.owned,true);
        assert.ok(natural(row.wallet?.updatedAt) && row.wallet.updatedAt>updated);
        updated=row.wallet.updatedAt;
      }
    }
    for (const flag of ['originalUnloaded','previousDaemonStopped','backupUnchanged','restoredIntoNewWallet'])
      assert.equal(row[flag],event==='restore'?true:undefined);
    assert.equal(row.backupCreated,event==='backup'?true:undefined);
    if (id!=='C' || !observed) {
      assert.equal(row.wallet,undefined);
      assert.equal(row.balance,undefined);
    }
    if (id!=='B' || !(observed || event.startsWith('scan '))) assert.equal(row.index,undefined);
    return row;
  }

  take('B','ready',0,0,'');
  take('A','ready',0,0);
  const {recipient:address}=take('C','ready',0,0);
  assert.match(address,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  if (vm) assert.equal(new Set(Object.values(boots)).size,3);
  take('A','fund',101,0,'B');
  for (const id of 'ABC') take(id,'connected',101,0,id==='B'?'AC':'B');
  const backup=take('C','backup',101,0,'B');
  assert.deepEqual(backup.wallet,{height:101,tip:tips.get(101),peers:1,updatedAt:updated,stale:false,
    walletLocked:true,spendableSats:0,pendingSats:0,immatureSats:0,lockedSats:0,receipts:[],
    receive:{address,expectedSats:amount,status:'waiting',confirmedSats:0,pendingSats:0,payments:[]}});
  assert.equal(backup.balance,undefined);
  const {txid,signedDigest,vsize,feeSats}=take('A','pay '+address,101,1,'B');
  assert.match(txid,hex);
  assert.match(signedDigest,hex);
  assert.deepEqual([vsize,feeSats],[1455,2910]);

  function observe(height,restore=false) {
    const paid=height===102 || height===104;
    const confirmations=Number(paid), pending=Number(!paid);
    const event='audit '+height;
    const c=take('C',restore?'restore':event,height,pending,'B');
    const b=take('B',height===101?'scan '+address:event,height,pending,height===102?'C':'AC');
    const rows=[c,b];
    if (height!==102) rows.push(take('A',event,height,pending,'B'));
    for (const row of rows) {
      assert.equal(row.verified,true);
      assert.equal(row.txid,txid);
      assert.equal(row.signedDigest,signedDigest);
      assert.match(row.utxoHash,hex);
      if (!ledgers.has(height)) ledgers.set(height,row.utxoHash);
      assert.equal(row.utxoHash,ledgers.get(height));
      if (row!==b) {
        assert.equal(row.creditedOnChain,paid);
        vout??=row.vout;
        assert.ok(vout===0 || vout===1);
        assert.equal(row.vout,vout);
      }
    }
    if (height===101) {
      const a=rows[2];
      assert.ok(natural(a.txSentBytes) && a.txSentBytes>0);
      assert.equal(a.txSentBytes,b.txReceivedBytes);
      assert.equal(b.txSentBytes,c.txReceivedBytes);
      assert.ok(natural(b.txSentBytes) && b.txSentBytes>0);
    }
    const tip=c.tip, spendableSats=paid?amount:0, pendingSats=paid?0:amount;
    const view=c.wallet;
    assert.ok(Array.isArray(view.receipts) && view.receipts.length===1);
    const {time}=view.receipts[0];
    assert.ok(natural(time) && time>0);
    assert.deepEqual(c.balance,{spendableSats,pendingSats,locked:true});
    const status=paid?'confirmed':'pending';
    const payment={txid,vout,amountSats:amount,confirmations,blockHeight:paid?height:null,time,status};
    assert.deepEqual(view,{height,tip,peers:1,updatedAt:updated,stale:false,
      walletLocked:true,spendableSats,pendingSats,immatureSats:0,lockedSats:0,
      receipts:[{...payment,address}],
      receive:{address,expectedSats:amount,status,confirmedSats:spendableSats,pendingSats,payments:[payment]}});
    const index=b.index;
    assert.ok(index);
    assert.match(index.previous,hex);
    const previous=height===101?index.previous:height===103?replacement:tips.get(height-1);
    assert.deepEqual(index,{height,tip,previous,blockTransactions:1+confirmations,
      peers:b.connections,txCount:height+2,pending,stale:false,txid,blockHash:paid?tip:null,
      confirmations,feeSats,address,balanceSats:spendableSats,spendableSats,pendingSats,
      receivedSats:spendableSats,receipts:1,
      ...(height>=103?{removedHash:tips.get(102),replacement}:{})});
    return view;
  }

  observe(101);
  take('A','disconnect',101,1,'');
  take('B','one-peer',101,1,'C');
  take('B','confirm',102,0,'C');
  const before=observe(102), after=observe(102,true);
  // Core may assign a fresh wallet time to a historical receipt during the rescan.
  assert.deepEqual({...before.receipts[0],time:after.receipts[0].time},after.receipts[0]);
  replacement=take('A','compete',103,1,'').replacement;
  assert.match(replacement,hex);
  take('A','reconnect',103,1,'B');
  observe(103);
  take('B','confirm',104,0,'AC');
  observe(104);
  for (const id of 'CAB') take(id,'halt',104,0,id==='B'?'':'B');
  assert.equal(pos,run.events.length);
  assert.equal(new Set([replacement,...tips.values()]).size,6);
  assert.equal(new Set(ledgers.values()).size,4);
  return [txid,signedDigest,address,replacement,...[101,102,103,104].map(h=>tips.get(h)),...Object.values(boots)];
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  const identities=['proc','vm'].flatMap(mode=>
    verifyReceive(read('evidence/v0.11-dev.2/'+mode+'.json'),mode==='vm'));
  assert.equal(new Set(identities).size,identities.length,'Unexpected identity reuse');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified pre-payment backups, locked restores, rollbacks and reconfirmations in two isolated trials.');
}
