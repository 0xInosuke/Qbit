// Check recorded dependency and wallet histories without starting a daemon.
// Consistency with the local files cannot establish the origin of a report.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = path => new URL('../'+path,import.meta.url);
const read = path => JSON.parse(readFileSync(file(path)));
const sha = path => createHash('sha256').update(readFileSync(file(path))).digest('hex');
const daemon = read('evidence/v0.9/guard.json').daemonSHA256;
const hex = /^[0-9a-f]{64}$/;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const common = ['lab/cluster.py','lab/pair.py','lab/accept.py','link.mjs','lab/pair-guest.mjs',
  'core/wire-links.mjs','core/p2p-node.mjs','core/qbit-p2p-32.1.patch',
  'core/keypath.mjs','core/bitcoin-rules.mjs','core/relay-pair.mjs'];
const extra = ['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];

function verifyInputs(report,vm) {
  assert.equal(report.result,'pass');
  assert.ok(Date.parse(report.started_utc)<Date.parse(report.completed_utc));
  assert.equal(report.topology,vm ? 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
    : 'Three local processes, native loopback P2P');
  assert.equal(vm ? report.all_guests_powered_off : report.clean_shutdown,true);
  assert.match(daemon,hex);
  assert.equal(report.daemon_sha256,daemon);
  const paths = vm ? [...common,...extra] : [...common,'lab/partition.py','core/pair-cli.mjs'];
  assert.deepEqual(report.source_sha256,Object.fromEntries(paths.map(p=>[p,sha(p)])));
  assert.ok(Array.isArray(report.events));
}

export function verifyPair(report,vm) {
  verifyInputs(report,vm);
  const rows = report.events;
  const boots = new Set(), active = new Map(), utxos = new Map();
  const tips = new Map([[0,genesis]]);
  const offline = new Set();
  let index = 0;

  function take(id,event,height,pending,links) {
    const row = rows[index++];
    assert.ok(row,'Missing '+id+' '+event+' event');
    assert.deepEqual([row.id,row.event],[id,event]);
    assert.ok([height].flat().includes(row.height),'Unexpected height during '+event);
    assert.ok([pending].flat().includes(row.pending),'Unexpected pool size during '+event);
    assert.match(row.tip,hex);
    if (!tips.has(row.height)) tips.set(row.height,row.tip);
    assert.equal(row.tip,tips.get(row.height));
    assert.equal(row.chainwork,(2*(row.height+1)).toString(16).padStart(64,'0'));
    assert.ok(Number.isInteger(row.connections) && row.connections>=0 && row.connections<=(id==='B'?2:1));
    if (event==='ready') {
      const restored = row.height!==0;
      assert.equal(row.restored,restored);
      assert.ok(Number.isSafeInteger(row.dumpBytes) && (restored ? row.dumpBytes>0 : row.dumpBytes===0));
      if (restored) offline.add(id);
      assert.equal(row.core,320100);
      assert.match(row.node,/^v24\./);
      assert.match(row.boot,/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.ok(!boots.has(row.boot) && !active.has(id),'Unexpected boot identity');
      boots.add(row.boot);
      active.set(id,row.boot);
      if (vm) {
        assert.equal(row.ip,hosts[id]);
        assert.equal(row.offline,restored);
        assert.deepEqual(row.peers,Object.values(hosts).filter(ip=>ip!==row.ip));
      } else {
        assert.ok(Number.isInteger(row.endpoint) && row.endpoint>0 && row.endpoint<=65535);
      }
    }
    assert.ok(active.has(id));
    assert.equal(row.boot,active.get(id));
    if (event==='disconnect') offline.add(id);
    if (event==='listen' || event==='reconnect') offline.delete(id);
    assert.equal(row.networkactive,!offline.has(id));
    for (const n of [row.txSentBytes,row.txReceivedBytes]) assert.ok(Number.isSafeInteger(n) && n>=0);
    if (row.connections===0) assert.deepEqual([row.txSentBytes,row.txReceivedBytes],[0,0]);
    if (vm) {
      assert.ok(Array.isArray(row.channels));
      assert.equal(row.channels.length,new Set(row.channels).size);
      const allowed = id==='B'?[hosts.A,hosts.C]:[hosts.B];
      assert.ok(row.channels.every(ip=>allowed.includes(ip)));
    }
    if (links!==undefined) {
      assert.equal(row.connections,links.length);
      if (vm) assert.deepEqual(row.channels,[...links].map(k=>hosts[k]).sort());
    }
    if (event==='halt') {
      assert.equal(row.daemonStopped,true);
      active.delete(id);
    }
    return row;
  }

  const firstBoot = take('B','ready',0,0,'');
  take('A','ready',0,0);
  const {recipient} = take('C','ready',0,0);
  assert.match(recipient,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  take('A','fund',101,0);
  for (const id of 'ABC') take(id,'connected',101,0,id==='B'?'AC':'B');
  take('C','disconnect',101,0,'');
  take('B','one-peer',101,0,'A');
  const sent = take('A','create '+recipient,101,2,'B');

  const pair = sent.pair;
  assert.ok(Array.isArray(pair?.ids) && pair.ids.length===2);
  assert.ok(Array.isArray(pair.digests) && pair.digests.length===2);
  const identities = [...pair.ids,...pair.digests];
  for (const value of identities) assert.match(value,hex);
  assert.equal(new Set(identities).size,4);
  assert.deepEqual(pair.vsize,[1455,1412]);
  assert.deepEqual(pair.fees,pair.vsize.map(n=>2*n));
  assert.equal(pair.paymentSats,700_000_000);

  function checkPair(row) {
    const confirmed = row.height===102 || row.height===104;
    assert.deepEqual(row.pair,pair);
    assert.equal(row.confirmed,confirmed);
    if (row.id==='C') {
      assert.deepEqual(row.receipt,{locked:true,confirmations:Number(confirmed),receipts:1,
        pendingSats:confirmed ? 0 : pair.paymentSats,spendableSats:confirmed ? pair.paymentSats : 0});
    }
    return row;
  }
  checkPair(sent);

  function checkHop(source,dest) {
    // Both messages must account for at least the two serialized transactions.
    const witness = 2+1+3+3309+3+1952;
    assert.ok(source.txSentBytes >= 137+94+2*witness);
    assert.equal(source.txSentBytes,dest.txReceivedBytes);
  }

  const recv = checkPair(take('B','pending',101,2,'A'));
  const source = checkPair(take('A','pending',101,2,'B'));
  checkHop(source,recv);
  take('C','empty',101,0,'');
  take('A','disconnect',101,2,'');
  take('B','alone',101,2,'');
  take('B','halt',101,2,'');
  const recovered = checkPair(take('B','ready',101,2,''));
  assert.equal(recovered.loadedFromDisk,true);
  assert.equal(recovered.offlineRelayRefused,true);
  if (!vm) assert.equal(firstBoot.endpoint,recovered.endpoint);
  assert.equal(recovered.txReceivedBytes,0);
  take('B','listen',101,2,'');
  // The recipient may receive either transaction before the host can
  // observe the connection. Only the later settled pool must contain both.
  take('C','reconnect',101,[0,1,2],'B');
  take('B','one-peer',101,2,'C');
  const retry = checkPair(take('B','relay',101,2,'C'));
  assert.deepEqual([retry.previewOnly,retry.explicitRelay,retry.interface],[true,true,vm?'API':'CLI']);
  const dest = checkPair(take('C','pending',101,2,'B'));
  const miner = checkPair(take('B','pending',101,2,'C'));
  checkHop(miner,dest);

  function audit(row) {
    checkPair(row);
    assert.equal(row.verified,true);
    assert.match(row.utxoHash,hex);
    if (!utxos.has(row.height)) utxos.set(row.height,row.utxoHash);
    assert.equal(row.utxoHash,utxos.get(row.height));
  }
  take('B','mine',102,0,'C');
  audit(take('B','audit 102',102,0,'C'));
  audit(take('C','audit 102',102,0,'B'));
  checkPair(take('A','fork',103,2,''));
  take('A','reconnect',103,2,'B');
  // The competing branch may already have propagated during handshaking.
  take('B','connected',[102,103],[0,1,2],'AC');
  for (const id of 'ABC') audit(take(id,'audit 103',103,2,id==='B'?'AC':'B'));
  take('B','mine',104,0,'AC');
  for (const id of 'ABC') audit(take(id,'audit 104',104,0,id==='B'?'AC':'B'));
  take('C','halt',104,0,'B');
  const restored = take('C','ready',104,0,'');
  assert.equal(restored.walletReloaded,true);
  audit(restored);
  take('C','halt',104,0,'');
  for (const id of 'BA') take(id,'halt',104,0);
  assert.equal(index,rows.length);
  assert.equal(active.size,0);
  assert.equal(boots.size,5);
  assert.equal(new Set(tips.values()).size,5);
  assert.equal(new Set(utxos.values()).size,3);
  return [recipient,...identities,...[101,102,103,104].map(h=>tips.get(h)),...utxos.values(),...boots];
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  const unique = [];
  for (const kind of ['proc','vm']) {
    for (const suffix of ['a','b']) {
      const report = read('evidence/v0.9-dev.3/'+kind+'-'+suffix+'.json');
      unique.push(...verifyPair(report,kind==='vm'));
    }
  }
  assert.equal(new Set(unique).size,unique.length,'Unexpected identity reuse across runs');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified dependent payments, pool recovery and reconfirmation in two process and two VM runs.');
}
