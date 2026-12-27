// Verify archived index observations against independent wallet and ledger
// observations. File hashes check consistency, not the origin of the report.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = path=>new URL('../'+path,import.meta.url);
const read = path=>JSON.parse(readFileSync(file(path)));
const sha = path=>createHash('sha256').update(readFileSync(file(path))).digest('hex');
const daemon = read('evidence/v0.9/guard.json').daemonSHA256;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const common = ['lab/cluster.py','lab/accept.py','lab/partition.py','lab/partition-guest.mjs',
  'lab/explorer.py','lab/explorer-guest.mjs','native/index.mjs','link.mjs','core/wire-links.mjs',
  'core/p2p-node.mjs','core/qbit-p2p-32.1.patch','core/reannounce.mjs'];
const guests = ['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];
const hex = /^[a-f0-9]{64}$/;
const amount = 700_000_000;

export function verifyExplorer(run,vm) {
  assert.equal(run.result,'pass');
  assert.ok(Date.parse(run.started_utc)<Date.parse(run.completed_utc));
  assert.match(daemon,hex);
  assert.equal(run.daemon_sha256,daemon);
  const paths = vm?[...common,...guests]:common;
  assert.deepEqual(run.source_sha256,Object.fromEntries(paths.map(path=>[path,sha(path)])));
  assert.equal(vm?run.all_guests_powered_off:run.clean_shutdown,true);
  assert.equal(run.topology,vm?'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
    :'Three local processes, native loopback P2P');
  const boots = {}, tips = new Map([[0,genesis]]), ledgers = new Map();
  let pos = 0, replacement;
  function take(id,event,height,pending,links) {
    const row = run.events[pos++];
    assert.ok(row,'Missing '+id+' '+event);
    assert.deepEqual([row.id,row.event,row.height],[id,event,height]);
    assert.ok([pending].flat().includes(row.pending),'Unexpected pool size during '+event);
    assert.match(row.tip,hex);
    if (!tips.has(height)) tips.set(height,row.tip);
    assert.equal(row.tip,tips.get(height));
    assert.equal(row.chainwork,(2*(height+1)).toString(16).padStart(64,'0'));
    assert.equal(row.networkactive,links!=='' || id==='B');
    if (links!==undefined) {
      assert.equal(row.connections,links.length);
      if (vm) assert.deepEqual([...row.channels].sort(),[...links].map(k=>hosts[k]));
    }
    if (id==='B') assert.equal(row.walletCount,0);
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
    if (id!=='B' || !(event.startsWith('scan ') || event.startsWith('audit ')))
      assert.equal(row.index,undefined);
    return row;
  }

  take('B','ready',0,0,'');
  take('A','ready',0,0);
  const {recipient:address} = take('C','ready',0,0);
  assert.match(address,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  if (vm) assert.equal(new Set(Object.values(boots)).size,3);
  take('A','fund',101,0);
  for (const id of 'ABC') take(id,'connected',101,0,id==='B'?'AC':'B');
  take('A','disconnect',101,0,'');
  take('B','one-peer',101,0,'C');
  const sent = take('A','pay '+address,101,1,'');
  const {txid,signedDigest,feeSats} = sent;
  assert.match(txid,hex);
  assert.match(signedDigest,hex);
  assert.deepEqual([sent.offlineRetryRefused,sent.vsize,feeSats],[true,1455,2910]);

  function checkIndex(row,confirmed) {
    const {height,tip,pending,connections:peers} = row;
    const seen = row.index;
    assert.match(seen.previous,hex);
    if (height===103) replacement = seen.previous;
    const previous = height===101?seen.previous:height===103?replacement:tips.get(height-1);
    assert.deepEqual(seen,{height,tip,previous,blockTransactions:1+Number(confirmed),
      peers,txCount:height+2,pending,stale:false,txid,blockHash:confirmed?tip:null,
      confirmations:Number(confirmed),feeSats,address,balanceSats:confirmed?amount:0,
      spendableSats:confirmed?amount:0,pendingSats:confirmed?0:amount,
      receivedSats:confirmed?amount:0,receipts:1,
      ...(height>=103?{removedHash:tips.get(102),replacement}:{})});
  }

  function payment(row) {
    const confirmed = row.height===102 || row.height===104;
    assert.equal(row.txid,txid);
    if (!confirmed || row.id==='B') assert.equal(row.signedDigest,signedDigest);
    if (row.id==='B' || row.event.startsWith('audit ')) {
      assert.equal(row.verified,true);
      assert.match(row.utxoHash,hex);
      if (!ledgers.has(row.height)) ledgers.set(row.height,row.utxoHash);
      assert.equal(row.utxoHash,ledgers.get(row.height));
    }
    if (row.id==='B') checkIndex(row,confirmed);
    else {
      assert.equal(row.wallet.locked,true);
      assert.equal(row.wallet.confirmations,Number(confirmed));
      const pending = row.id==='A'?5_000_000_000-amount-feeSats:amount;
      assert.equal(row.wallet.pendingSats,confirmed?0:pending);
      if (row.id==='C') assert.equal(row.wallet.spendableSats,confirmed?amount:0);
      if (row.event.startsWith('audit '))
        assert.deepEqual([row.oldInputOnChain,row.creditedOnChain],[!confirmed,confirmed]);
    }
    return row;
  }

  payment(sent);
  take('A','reconnect',101,1,'B');
  take('B','connected',101,[0,1],'AC');
  const retry = payment(take('A','announce',101,1,'B'));
  assert.deepEqual([retry.previewOnly,retry.explicitRetry,retry.interface],[true,true,vm?'API':'CLI']);
  const c = payment(take('C','pending',101,1,'B'));
  const b = payment(take('B','scan '+address,101,1,'AC'));
  const a = payment(take('A','pending',101,1,'B'));
  assert.ok(a.txSentBytes>0 && b.txSentBytes>0);
  assert.equal(a.txSentBytes,b.txReceivedBytes);
  assert.equal(b.txSentBytes,c.txReceivedBytes);
  take('C','disconnect',101,1,'');
  take('B','one-peer',101,1,'A');
  take('B','confirm',102,0,'A');
  function audit(ids,height) {
    for (const id of ids) payment(take(id,'audit '+height,height,Number(height===103),
      id==='B'?(height===102?'A':'AC'):'B'));
  }
  audit('AB',102);
  payment(take('C','compete',103,1,''));
  take('C','reconnect',103,1,'B');
  audit('ABC',103);
  take('B','confirm',104,0,'AC');
  audit('ABC',104);
  for (const id of 'CAB') take(id,'halt',104,0,id==='B'?'':'B');
  assert.equal(pos,run.events.length);
  assert.equal(new Set([replacement,...tips.values()]).size,6);
  assert.equal(new Set(ledgers.values()).size,4);
  return [txid,signedDigest,address,replacement,...[101,102,103,104].map(h=>tips.get(h)),...Object.values(boots)];
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  const identities = ['proc','vm'].flatMap(mode=>
    verifyExplorer(read('evidence/v0.10-dev.1/'+mode+'.json'),mode==='vm'));
  assert.equal(new Set(identities).size,identities.length,'Unexpected identity reuse');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified live index observations across two independent three-node reorganizations.');
}
