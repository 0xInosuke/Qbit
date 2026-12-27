// Verify recorded single-peer recoveries without launching a node. The reports
// can demonstrate internal agreement but cannot authenticate their origin.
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
const common = ['lab/cluster.py','lab/accept.py','lab/reconnect.py','lab/pair.py','lab/partition.py','link.mjs','lab/reconnect-guest.mjs',
  'lab/pair-guest.mjs','lab/miner-process.mjs','core/pair-status.mjs','core/watch-pair.mjs','core/wire-links.mjs',
  'core/p2p-node.mjs','core/qbit-p2p-32.1.patch','core/keypath.mjs','core/bitcoin-rules.mjs',
  'core/relay-pair.mjs'];
const extra = ['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];

function verifyInputs(report,vm) {
  assert.equal(typeof vm,'boolean');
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

const ms = n=>Number.isSafeInteger(n) && n>=0;
function verifyWatch(row,budget,pair) {
  const w = row.watch;
  assert.equal(w?.budgetMs,budget);
  assert.equal(w.intervalMs,250);
  assert.equal(w.tip,row.tip);
  assert.ok(Number.isSafeInteger(w.peerId) && w.peerId>=0);
  assert.ok(Number.isSafeInteger(w.samples) && w.samples>=1);
  assert.ok(ms(w.elapsedMs) && ms(w.largestGapMs) && w.largestGapMs<=w.elapsedMs);
  if (budget===0) assert.equal(w.samples,1);
  if (w.samples===1) assert.equal(w.largestGapMs,0);
  assert.ok(Array.isArray(w.firstMs) && w.firstMs.length===2);
  for (const t of w.firstMs) assert.ok(t===null || (ms(t) && t<=w.elapsedMs));
  const [parent,child] = w.firstMs;
  // In this exercise the child spends an unconfirmed output of this parent.
  if (child!==null) {
    assert.ok(parent!==null && parent<=child);
    // Reading and checking the bytes takes additional time after the last
    // sample. The largest inter-sample gap must precede that final sighting.
    assert.ok(w.largestGapMs<=child && child-parent<=(w.samples-1)*w.largestGapMs);
  }
  const count = w.firstMs.filter(t=>t!==null).length;
  assert.equal(w.state,['unobserved','partial','pending'][count]);
  // Pool inspection follows the watch. A transaction may arrive between them.
  assert.ok(row.pending>=count);
  assert.deepEqual(w.digests,count===2?pair.digests:null);
  if (count!==2) {
    assert.ok(w.elapsedMs>=budget,'Fallback before the passive watch expired');
    assert.ok(w.largestGapMs<=3000 && (budget===0 || w.samples>=6),'Inconclusive passive watch');
  }
  if (count>0) assert.ok(row.txReceivedBytes>=137+witness+21);
  if (count===2) assert.ok(totals.includes(row.txReceivedBytes));
}

export function verifyReconnect(report,vm,policy) {
  assert.ok(['immediate','wait'].includes(policy));
  verifyInputs(report,vm);
  const passive = policy==='wait'?15_000:0;
  const boots = new Map(), offline = new Set();
  const tips = new Map([[0,genesis]]), utxos = new Map([[0,emptyLedger]]);
  let index = 0, generation = 1;

  function audit(row) {
    assert.equal(row.verified,true);
    assert.match(row.utxoHash,hex);
    if (!utxos.has(row.height)) utxos.set(row.height,row.utxoHash);
    assert.equal(row.utxoHash,utxos.get(row.height));
  }

  function take(id,event,height,pending,links) {
    const row = report.events[index++];
    assert.ok(row,'Missing '+id+' '+event+' event');
    assert.deepEqual([row.id,row.event,row.height],[id,event,height]);
    assert.ok([pending].flat().includes(row.pending),'Unexpected pool size during '+event);
    assert.match(row.tip,hex);
    if (!tips.has(height)) tips.set(height,row.tip);
    assert.equal(row.tip,tips.get(height));
    assert.equal(row.chainwork,(2*(height+1)).toString(16).padStart(64,'0'));

    if (event==='ready') {
      assert.equal(row.restored,false);
      if (id!=='B') assert.equal(row.dumpBytes,0);
      assert.equal(row.core,320100);
      assert.match(row.node,/^v24\./);
      assert.match(row.boot,/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      boots.set(id,row.boot);
      if (vm) {
        assert.equal(row.ip,hosts[id]);
        assert.equal(row.offline,false);
        assert.deepEqual(row.peers,Object.values(hosts).filter(ip=>ip!==row.ip));
      } else {
        assert.ok(Number.isInteger(row.endpoint) && row.endpoint>0 && row.endpoint<=65535);
      }
    }
    assert.equal(row.boot,boots.get(id));
    if (event==='restart') {
      ++generation;
      if (vm) assert.equal(row.offline,true);
    }
    if (event==='disconnect' || event==='restart') offline.add(id);
    if (event==='listen' || event==='reconnect') offline.delete(id);
    assert.equal(row.networkactive,!offline.has(id));

    if (links!==undefined) {
      assert.equal(row.connections,links.length);
      if (vm) assert.deepEqual(row.channels,[...links].map(k=>hosts[k]).sort());
    } else {
      // The outer nodes may still be negotiating with B at first startup.
      assert.ok([0,1].includes(row.connections));
      if (vm) assert.ok(Array.isArray(row.channels) && row.channels.length<=1 &&
        row.channels.every(ip=>ip===hosts.B));
    }
    for (const n of [row.txSentBytes,row.txReceivedBytes]) {
      assert.ok(Number.isSafeInteger(n) && n>=0 && n<=Math.max(...totals));
      if (!row.connections || (height!==102 && pending===0)) assert.equal(n,0);
    }
    if (id==='B') {
      assert.equal(row.generation,generation);
      assert.equal(row.walletCount,0);
      assert.equal(row.dumpPresent,event==='halt');
      assert.equal(row.pair,undefined);
      assert.equal(row.interface,undefined);
      if (event==='ready') audit(row);
      if (event==='crash' || event==='halt') {
        assert.equal(row.daemonStopped,true);
        assert.equal(row.exit,event==='crash'?'SIGKILL':'clean');
      }
    }
    if (event==='halt') assert.equal(row.daemonStopped,true);
    if (event==='relay' || event.startsWith('watch ')) assert.ok(ms(row.hostSinceJoinMs));
    else assert.equal(row.hostSinceJoinMs,undefined);
    return row;
  }

  const miner = take('B','ready',0,0,'');
  const sender = take('A','ready',0,0);
  const payee = take('C','ready',0,0);
  if (!vm) assert.equal(new Set([miner.endpoint,sender.endpoint,payee.endpoint]).size,3);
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
  assert.deepEqual(pair.vsize,[1455,1412]);
  assert.deepEqual(pair.fees,pair.vsize.map(n=>2*n));
  assert.equal(pair.paymentSats,700_000_000);

  function wallet(row) {
    const confirmed = row.height===102;
    assert.deepEqual(row.pair,pair);
    assert.equal(row.confirmed,confirmed);
    if (row.id==='C') {
      assert.deepEqual(row.receipt,{locked:true,confirmations:Number(confirmed),receipts:1,
        pendingSats:confirmed ? 0 : pair.paymentSats,spendableSats:confirmed ? pair.paymentSats : 0});
    }
    if (confirmed) audit(row);
    return row;
  }

  function checkpoint(row) {
    audit(row);
    const empty = row.event==='restart';
    assert.equal(row.observation,empty?'unobserved':row.height===102?'confirmed':'pending');
    assert.deepEqual(row.digests,empty?null:pair.digests);
    return row;
  }

  wallet(signed);
  const recipientPool = wallet(take('C','pending',101,2,'B'));
  const hub = checkpoint(take('B','pending '+pair.ids.join(' '),101,2,'AC'));
  const senderPool = wallet(take('A','pending',101,2,'B'));
  checkHop(senderPool,hub);
  checkHop(hub,recipientPool);
  assert.equal(recipientPool.txSentBytes,0);
  assert.equal(senderPool.txReceivedBytes,0);
  assert.equal(signed.txReceivedBytes,0);
  assert.ok(signed.txSentBytes<=senderPool.txSentBytes);

  let prior = hub;
  for (const [source,live] of [['C','AC'],['A','C']]) {
    const crash = checkpoint(take('B','crash',101,2,live));
    assert.equal(crash.txSentBytes,prior.txSentBytes);
    assert.equal(crash.txReceivedBytes,prior.txReceivedBytes);
    for (const id of live) take(id,'disconnect',101,2,'');
    assert.deepEqual(offline,new Set(['A','C']));
    checkpoint(take('B','restart',101,0,''));
    take('B','listen',101,0,'');
    const joined = take(source,'reconnect',101,2,'B');
    assert.equal(joined.txReceivedBytes,0);
    function watch(budget) {
      const row = take('B','watch '+source+' '+budget,101,[0,1,2],source);
      assert.equal(row.txSentBytes,0);
      verifyWatch(row,budget,pair);
      return row;
    }

    // A successful passive observation skips the relay. A miss permits
    // one announcement and one bounded watch on the same connection.
    const initial = watch(passive);
    let recovered = initial, lastSource = joined;
    if (initial.watch.state!=='pending') {
      const retry = wallet(take(source,'relay',101,2,'B'));
      assert.deepEqual([retry.previewOnly,retry.explicitRelay,retry.interface],[true,true,vm?'API':'CLI']);
      assert.equal(retry.txReceivedBytes,0);
      assert.ok(joined.txSentBytes<=retry.txSentBytes && initial.txReceivedBytes<=retry.txSentBytes);
      lastSource = retry;
      recovered = watch(45_000);
      // The host timer starts anew at each join. It need not match the
      // monotonic clock used by the guest to sample its local mempool.
      assert.ok(initial.hostSinceJoinMs<=retry.hostSinceJoinMs && retry.hostSinceJoinMs<=recovered.hostSinceJoinMs);
      assert.equal(recovered.watch.peerId,initial.watch.peerId);
      assert.equal(recovered.watch.state,'pending');
      assert.ok(initial.txReceivedBytes<=recovered.txReceivedBytes);
    }
    const sent = wallet(take(source,'pending',101,2,'B'));
    assert.equal(sent.txReceivedBytes,0);
    assert.ok(lastSource.txSentBytes<=sent.txSentBytes);
    checkHop(sent,recovered);
    prior = recovered;
  }

  // C still knows the pair. The final connection should add no tx traffic.
  function settled(row) {
    const bytes = prior.txReceivedBytes;
    assert.equal(row.txSentBytes,row.id==='A'?bytes:0);
    assert.equal(row.txReceivedBytes,row.id==='B'?bytes:0);
  }
  settled(take('C','reconnect',101,2,'B'));
  settled(take('B','connected',101,2,'AC'));
  settled(take('B','mine',102,0,'AC'));
  for (const id of 'ABC') {
    const row = take(id,'audit 102',102,0,id==='B'?'AC':'B');
    if (id==='B') checkpoint(row);
    else wallet(row);
    settled(row);
  }
  for (const id of 'CA') settled(take(id,'halt',102,0,'B'));
  checkpoint(take('B','halt',102,0,''));
  assert.equal(index,report.events.length);
  assert.equal(new Set(boots.values()).size,3);
  assert.equal(new Set(tips.values()).size,3);
  assert.equal(new Set(utxos.values()).size,3);
  const unique = [recipient,...identities,tips.get(101),tips.get(102),utxos.get(101),utxos.get(102),...boots.values()];
  assert.equal(new Set(unique).size,unique.length,'Unexpected identity reuse within a run');
  return unique;
}

export function verifyArchive() {
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  const unique = [];
  for (const kind of ['proc','vm']) {
    for (const policy of ['immediate','wait']) {
      const report = read('evidence/v0.9-dev.5/'+kind+'-'+policy+'.json');
      unique.push(...verifyReconnect(report,kind==='vm',policy));
    }
  }
  assert.equal(new Set(unique).size,unique.length,'Unexpected identity reuse across runs');
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified immediate and delayed reconnection, bounded fallback and single payment across four runs.');
}
