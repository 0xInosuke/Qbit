// Offline consistency checks for the archived v0.9 runs. No node or VM is started.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = name => new URL('../'+name,import.meta.url);
const sha = name => createHash('sha256').update(readFileSync(file(name))).digest('hex');
const record = name => JSON.parse(readFileSync(file('evidence/v0.9/'+name+'.json')));
const files = ['link.mjs','lab/wire-guest.mjs','core/wire-links.mjs','core/p2p-node.mjs',
  'core/qbit-p2p-32.1.patch','lab/cluster.py','lab/accept.py','lab/mesh.py',
  'lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs','lab/wire.py'];
const sources = Object.fromEntries(files.map(name=>[name,sha(name)]));
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hash = /^[0-9a-f]{64}$/;
const ids = ['A','B','C'], ips = {A:'10.17.17.1',B:'10.17.17.2',C:'10.17.17.3'};
const guard = record('guard'), daemon = guard.daemonSHA256;
assert.match(daemon,hash);
if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
const seen = new Set([genesis]);
function unique(value) {
  assert.ok(!seen.has(value),'Unexpected repeated value in independent evidence');
  seen.add(value);
}
function header(r) {
  assert.equal(r.result,'pass');
  assert.equal(r.daemon_sha256 ?? r.daemonSHA256,daemon);
  const time = Date.parse(r.completed_utc ?? r.completedUTC);
  assert.ok(Number.isFinite(time));
  unique(time);
  if (r.started_utc) assert.ok(Date.parse(r.started_utc) < time);
  else assert.match(r.node,/^v24\./);
}

header(guard);
assert.deepEqual([guard.network,guard.processes,guard.host,guard.alias],
  ['private regtest',2,'127.0.0.1','127.0.0.2']);
for (const key of ['ignoredConfig','ignoredSettings','filesUnchanged','cleanShutdown']) assert.equal(guard[key],true);
assert.deepEqual(guard.controlsBeforeAndAfter,{rpcAuthChallenge:true,nativePeerHandshake:true});
for (const key of ['rpc','p2p']) assert.deepEqual(guard.sockets[key],{source:'closed',destination:'no listener'});

// A single QBIT input and two 34-byte output scripts. Core counts a 24-byte
// header on v1 or 21 bytes of framing for the short tx message type on v2.
const base = 4+1+41+1+2*(8+1+34)+4, witness = 2+1+3+3309+3+1952;
function payment(row,[a,b,c],sent,received) {
  assert.match(row.txid,hash);
  unique(row.txid);
  assert.equal(row.vsize,Math.ceil((4*base+witness)/4));
  assert.equal(row.feeSats,2*row.vsize);
  assert.deepEqual([a.length,b.length,c.length],[1,2,1]);
  assert.deepEqual([...b].sort(),[...a,...c].sort());
  const legs = [a[0],c[0]].map(version=>{
    assert.ok(['v1','v2'].includes(version));
    return base+witness+(version === 'v1' ? 24 : 21);
  });
  assert.deepEqual(sent,[...legs,0]);
  assert.deepEqual(received,[0,...legs]);
}

function state(row,height) {
  assert.equal(row.height,height);
  assert.match(row.tip,hash);
  assert.equal(row.chainwork,((height+1)*2).toString(16).padStart(64,'0'));
}

function processRun(r) {
  header(r);
  assert.deepEqual([r.network,r.topology,r.processes],['native loopback regtest','A -> B <- C',3]);
  assert.deepEqual(r.refusedStartupOptions,['wrongChain','missingData','invalidBind','overrideBind',
    'overrideConnect','peerWithHost','peerOutOfRange','peerSelf','peerRPC','duplicatePeer',
    'rpcCollision','otherRPCBind','enableDiscovery','changePolicy','activationOverride']);
  assert.deepEqual(r.unavailableRPC,['addnode','addconnection','addpeeraddress','sendmsgtopeer']);
  payment(r,r.transports,r.txBytesSentABC,r.txBytesReceivedABC);
  assert.deepEqual(r.pendingPoolsBeforeMining,[1,1,1]);
  assert.deepEqual(r.witnessBytes,[3309,1952]);
  assert.equal(r.confirmedBy,'B');
  assert.equal(r.spendableSats,700_000_000);
  for (const [row,h] of [[r.common,102],[r.disconnectedC,103],[r.joined,105],[r.restored,106]]) {
    state(row,h);
    unique(row.tip);
    if (h !== 103) { assert.match(row.utxoHash,hash); unique(row.utxoHash); }
  }
  assert.ok(r.joined.chainwork > r.disconnectedC.chainwork);
  for (const key of ['orphanedRewardRemoved','verifyChainLevel4','cleanShutdown']) assert.equal(r[key],true);
}

function vmRun(r) {
  header(r);
  assert.equal(r.topology,'Three QEMU TCG Linux guests on one host, private socketpair Ethernet');
  assert.ok(Number.isFinite(Date.parse(r.started_utc)));
  assert.deepEqual(r.source_sha256,sources);
  assert.equal(r.all_guests_powered_off,true);
  const boots = {}, tips = {0:genesis};
  let i = 0;
  function take(id,event,height,pending=0) {
    const row = r.events[i++];
    assert.deepEqual([row.id,row.event,row.pending],[id,event,pending]);
    state(row,height);
    if (!tips[height]) { unique(row.tip); tips[height] = row.tip; }
    assert.equal(row.tip,tips[height]);
    if (event === 'ready') {
      assert.match(row.boot,/^[a-f0-9-]{36}$/);
      unique(row.boot);
      boots[id] = row.boot;
      assert.match(row.node,/^v24\./);
      assert.equal(row.core,320100);
      assert.equal(row.offline,false);
      assert.equal(row.pinControls,id === 'A');
      assert.equal(row.ip,ips[id]);
      assert.deepEqual(row.peers,Object.values(ips).filter(ip=>ip !== row.ip));
    }
    assert.equal(row.boot,boots[id]);
    if (event === 'split') assert.equal(row.channels,undefined);
    else {
      const {active,established,closed,rejected} = row.channels;
      for (const n of [established,closed,rejected]) assert.ok(Number.isSafeInteger(n) && n >= 0);
      assert.equal(established-closed,active.length);
      const expected = id === 'B' ? [ips.A,ips.C] : [ips.B];
      assert.ok(active.every(ip=>expected.includes(ip)));
      if (['connected','pending','return','audit 102','audit 105'].includes(event)) assert.deepEqual(active,expected);
    }
    return row;
  }
  const hub = take('B','ready',0);
  take('A','ready',0);
  const pins = take('B','pins',0);
  assert.equal(pins.clientRejected,true);
  assert.equal(pins.serverRejected,true);
  assert.ok(pins.channels.rejected >= hub.channels.rejected + 2);
  const {recipient} = take('C','ready',0);
  assert.match(recipient,/^qbcrt1z[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/);
  unique(recipient);
  take('A','fund',101);
  const transports = ids.map(id=>take(id,'connected',101).transports);
  const sent = take('A','send '+recipient,101,1);
  const pools = ids.toReversed().map(id=>take(id,'pending',101,1)).reverse();
  for (const row of pools) assert.equal(row.txid,sent.txid);
  payment(sent,transports,pools.map(row=>row.sent),pools.map(row=>row.received));
  function audit(height) {
    let digest;
    for (const id of ids) {
      const row = take(id,'audit '+height,height);
      assert.equal(row.verified,true);
      assert.equal(row.txid,sent.txid);
      assert.deepEqual(row.witnessBytes,[3309,1952]);
      assert.match(row.utxoHash,hash);
      digest ??= row.utxoHash;
      assert.equal(row.utxoHash,digest);
      if (id === 'C') assert.deepEqual(row.credit,{spendable:7,pendingCredit:0,immature:0});
    }
    unique(digest);
  }
  take('B','mine 1',102);
  audit(102);
  const fork = take('C','split',103);
  const winner = take('B','mine 3',105);
  assert.ok(winner.chainwork > fork.chainwork);
  const rejoined = take('C','return',105);
  assert.equal(rejoined.transports.length,1);
  assert.ok(['v1','v2'].includes(rejoined.transports[0]));
  audit(105);
  for (const id of ids.toReversed()) assert.equal(take(id,'halt',105).daemonStopped,true);
  assert.equal(i,r.events.length);
}

for (const label of ['a','b']) {
  processRun(record('p2p-'+label));
  vmRun(record('wire-'+label));
}
console.log('PASS: loopback guards, two process runs, two three-VM runs, payments and fork recovery.');
