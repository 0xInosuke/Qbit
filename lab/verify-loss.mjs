// Offline consistency checks for the native miner loss exercise. The reports
// contain digests of the signed bytes, not the raw transactions or keys.
// Matching files do not authenticate the party who generated a report.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = path => new URL('../'+path,import.meta.url);
const read = path => JSON.parse(readFileSync(file(path)));
const sha = path => createHash('sha256').update(readFileSync(file(path))).digest('hex');
const daemon = read('evidence/v0.9/guard.json').daemonSHA256;
const hex = /^[0-9a-f]{64}$/;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
// At height zero the serialized UTXO set is empty.
const emptyLedger = createHash('sha256').update(createHash('sha256').digest()).digest().reverse().toString('hex');
const hosts = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const common = ['lab/cluster.py','lab/accept.py','lab/loss.py','lab/pair.py','lab/partition.py','link.mjs','lab/loss-guest.mjs',
  'lab/pair-guest.mjs','lab/miner-process.mjs','core/pair-status.mjs','core/wire-links.mjs',
  'core/p2p-node.mjs','core/qbit-p2p-32.1.patch','core/keypath.mjs','core/bitcoin-rules.mjs',
  'core/relay-pair.mjs'];
const extra = ['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];

function verifyInputs(report,vm) {
  assert.equal(report.result,'pass');
  assert.ok(Date.parse(report.started_utc)<Date.parse(report.completed_utc));
  assert.equal(report.topology,vm ? 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
    : 'Three local processes, native loopback P2P');
  assert.equal(vm ? report.all_guests_powered_off : report.clean_shutdown,true);
  assert.match(daemon,hex);
  assert.equal(report.daemon_sha256,daemon);
  const paths = vm ? [...common,...extra] : [...common,'core/pair-cli.mjs'];
  assert.deepEqual(report.source_sha256,Object.fromEntries(paths.map(p=>[p,sha(p)])));
  assert.ok(Array.isArray(report.events));
}

// Each native tx message carries one complete transaction. The stripped sizes
// are 137 and 94 bytes. The witness includes marker, flag and length prefixes.
// Allow either v2 or v1 transport framing, but never a partial or doubled pair.
const witness = 2+1+3+3309+3+1952;
const payload = 137+94+2*witness;
const totals = [payload+2*21,payload+2*24];
function checkHop(source,dest) {
  assert.ok(totals.includes(source.txSentBytes),'Expected exactly one pair on the wire');
  assert.equal(source.txSentBytes,dest.txReceivedBytes);
}

export function verifyLoss(report,vm) {
  verifyInputs(report,vm);
  const boots = new Set(), active = new Map(), offline = new Set();
  const tips = new Map([[0,genesis]]), utxos = new Map([[0,emptyLedger]]);
  let index = 0;

  function take(id,event,height,pending,links) {
    const row = report.events[index++];
    assert.ok(row,'Missing '+id+' '+event+' event');
    assert.deepEqual([row.id,row.event],[id,event]);
    assert.equal(row.height,height);
    assert.ok([pending].flat().includes(row.pending),'Unexpected pool size during '+event);
    assert.match(row.tip,hex);
    if (!tips.has(height)) tips.set(height,row.tip);
    assert.equal(row.tip,tips.get(height));
    assert.equal(row.chainwork,(2*(height+1)).toString(16).padStart(64,'0'));
    if (event==='ready') {
      const restored = height!==0;
      assert.equal(row.restored,restored);
      if (id!=='B') assert.equal(row.dumpBytes,0);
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
    assert.ok(Number.isInteger(row.connections) && row.connections>=0 && row.connections<=(id==='B'?2:1));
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
    for (const n of [row.txSentBytes,row.txReceivedBytes]) {
      assert.ok(Number.isSafeInteger(n) && n>=0 && n<=Math.max(...totals));
      if (row.connections===0 || (height!==102 && row.pending===0 && !event.startsWith('peer ')))
        assert.equal(n,0);
    }
    if (id==='B') {
      assert.equal(row.walletCount,0);
      assert.equal(row.dumpPresent,height===102 && ['halt','ready'].includes(event));
      const probe = event.startsWith('probe ');
      const inspecting = ['arm','pending','halt','audit 102'].includes(event) || (height===102 && event==='ready');
      if (inspecting || probe || event==='ready') audit(row);
      if (inspecting || probe) assert.equal(row.interface,vm?'API':'CLI');
      if (!inspecting) assert.equal(row.pair,undefined);
      if (!inspecting && !probe) assert.equal(row.observation,undefined);
    }
    if (event==='halt') {
      assert.equal(row.daemonStopped,true);
      active.delete(id);
    }
    return row;
  }

  const first = take('B','ready',0,0,'');
  const sender = take('A','ready',0,0);
  const payee = take('C','ready',0,0);
  if (!vm) assert.equal(new Set([first.endpoint,sender.endpoint,payee.endpoint]).size,3);
  const {recipient} = payee;
  assert.match(recipient,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  take('A','fund',101,0);
  for (const id of 'ABC') take(id,'connected',101,0,id==='B'?'AC':'B');
  const signed = take('A','create '+recipient,101,2,'B');
  const pair = signed.pair;
  assert.ok(Array.isArray(pair?.ids) && pair.ids.length===2);
  assert.ok(Array.isArray(pair.digests) && pair.digests.length===2);
  const identities = [...pair.ids,...pair.digests];
  for (const value of identities) assert.match(value,hex);
  assert.equal(new Set(identities).size,4);
  assert.deepEqual(pair.vsize,[1455,1412]);
  assert.deepEqual(pair.fees,pair.vsize.map(n=>2*n));
  assert.equal(pair.paymentSats,700_000_000);

  function checkPair(row) {
    const confirmed = row.height===102;
    assert.deepEqual(row.pair,pair);
    if (row.id==='B') assert.equal(row.observation,confirmed?'confirmed':'pending');
    else assert.equal(row.confirmed,confirmed);
    if (row.id==='C') {
      assert.deepEqual(row.receipt,{locked:true,confirmations:Number(confirmed),receipts:1,
        pendingSats:confirmed ? 0 : pair.paymentSats,spendableSats:confirmed ? pair.paymentSats : 0});
    }
    return row;
  }

  function audit(row) {
    assert.equal(row.verified,true);
    assert.match(row.utxoHash,hex);
    if (!utxos.has(row.height)) utxos.set(row.height,row.utxoHash);
    assert.equal(row.utxoHash,utxos.get(row.height));
  }

  checkPair(signed);
  const recipientPool = checkPair(take('C','pending',101,2,'B'));
  const hub = checkPair(take('B','pending',101,2,'AC'));
  const senderPool = checkPair(take('A','pending',101,2,'B'));
  checkHop(senderPool,hub);
  checkHop(hub,recipientPool);
  assert.equal(recipientPool.txSentBytes,0);
  assert.equal(senderPool.txReceivedBytes,0);
  assert.equal(signed.txReceivedBytes,0);
  assert.ok(signed.txSentBytes<=senderPool.txSentBytes);

  let prior = hub;
  for (const [source,live] of [['C','AC'],['A','C']]) {
    for (const event of ['arm','halt']) {
      const row = checkPair(take('B',event,101,2,live));
      assert.equal(row.txSentBytes,prior.txSentBytes);
      assert.equal(row.txReceivedBytes,prior.txReceivedBytes);
      if (event==='halt') assert.equal(row.exit,'SIGKILL');
    }
    for (const id of live) take(id,'disconnect',101,2,'');
    assert.deepEqual(offline,new Set(['A','C']));
    const restart = take('B','ready',101,0,'');
    if (!vm) assert.equal(restart.endpoint,first.endpoint);
    const absent = take('B','probe '+pair.ids.join(' '),101,0,'');
    assert.equal(absent.observation,'unobserved');
    take('B','listen',101,0,'');
    const joined = take(source,'reconnect',101,2,'B');
    // Discovery may begin before the host can snapshot the new connection.
    const peer = take('B','peer '+source,101,[0,1,2],source);
    assert.equal(peer.txSentBytes,0);
    const retry = checkPair(take(source,'relay',101,2,'B'));
    assert.deepEqual([retry.previewOnly,retry.explicitRelay,retry.interface],[true,true,vm?'API':'CLI']);
    const recovered = checkPair(take('B','pending',101,2,source));
    const sent = checkPair(take(source,'pending',101,2,'B'));
    checkHop(sent,recovered);
    assert.equal(recovered.txSentBytes,0);
    assert.equal(joined.txReceivedBytes,0);
    assert.equal(retry.txReceivedBytes,0);
    assert.equal(sent.txReceivedBytes,0);
    assert.ok(joined.txSentBytes<=retry.txSentBytes);
    assert.ok(peer.txReceivedBytes<=recovered.txReceivedBytes && retry.txSentBytes<=sent.txSentBytes);
    prior = recovered;
  }

  // C already has both transactions. When it returns there must be no
  // second pair transfer. Only the A-to-B connection retains tx traffic.
  function settled(row) {
    const bytes = prior.txReceivedBytes;
    assert.equal(row.txSentBytes,row.id==='A'?bytes:0);
    assert.equal(row.txReceivedBytes,row.id==='B'?bytes:0);
  }
  settled(take('C','reconnect',101,2,'B'));
  settled(take('B','connected',101,2,'AC'));
  settled(take('B','mine',102,0,'AC'));
  for (const id of 'ABC') {
    const row = checkPair(take(id,'audit 102',102,0,id==='B'?'AC':'B'));
    if (id!=='B') audit(row);
    settled(row);
  }
  for (const id of 'CA') settled(take(id,'halt',102,0,'B'));
  const stopped = checkPair(take('B','halt',102,0,''));
  assert.equal(stopped.exit,'clean');
  const final = checkPair(take('B','ready',102,0,''));
  if (!vm) assert.equal(final.endpoint,first.endpoint);
  const last = checkPair(take('B','halt',102,0,''));
  assert.equal(last.exit,'clean');

  assert.equal(index,report.events.length);
  assert.equal(active.size,0);
  assert.equal(boots.size,6);
  assert.equal(new Set(tips.values()).size,3);
  assert.equal(new Set(utxos.values()).size,3);
  return [recipient,...identities,tips.get(101),tips.get(102),utxos.get(101),utxos.get(102),...boots];
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  const unique = [];
  for (const kind of ['proc','vm']) {
    for (const suffix of ['a','b']) {
      const report = read('evidence/v0.9-dev.4/'+kind+'-'+suffix+'.json');
      unique.push(...verifyLoss(report,kind==='vm'));
    }
  }
  assert.equal(new Set(unique).size,unique.length,'Unexpected identity reuse across runs');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified two unsaved pool losses, independent peer recovery and a durable block in each of four runs.');
}
