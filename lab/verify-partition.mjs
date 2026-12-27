// Offline consistency checks. These cannot establish the provenance of a log.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const file = path => new URL('../'+path,import.meta.url);
const read = path => JSON.parse(readFileSync(file(path)));
const sha = path => createHash('sha256').update(readFileSync(file(path))).digest('hex');
const daemon = read('evidence/v0.9/guard.json').daemonSHA256;
const hex = /^[0-9a-f]{64}$/;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const hosts = {A:'10.17.17.1', B:'10.17.17.2', C:'10.17.17.3'};
const base = ['lab/cluster.py','lab/partition.py','lab/accept.py','link.mjs','lab/partition-guest.mjs',
  'core/wire-links.mjs','core/p2p-node.mjs','core/qbit-p2p-32.1.patch','core/reannounce.mjs'];
const guests = ['lab/mesh.py','lab/native-init.sh','lab/archive.py','lab/create-mesh.mjs'];
const report = name => read('evidence/v0.9-dev.2/'+name+'.json');
const payment = 700_000_000;

function block(row,height) {
  assert.equal(row.height,height);
  assert.match(row.tip,hex);
  // Unchanged regtest target in this exercise.
  assert.equal(row.chainwork,(2*(height+1)).toString(16).padStart(64,'0'));
}

export function verifyPartition(run,vm) {
  assert.equal(run.result,'pass');
  assert.ok(Date.parse(run.completed_utc)>Date.parse(run.started_utc));
  assert.equal(run.daemon_sha256,daemon);
  const paths = vm ? [...base,...guests] : base;
  assert.deepEqual(run.source_sha256,Object.fromEntries(paths.map(path=>[path,sha(path)])));
  assert.equal(vm ? run.all_guests_powered_off : run.clean_shutdown,true);
  assert.equal(run.topology,vm ? 'Three QEMU TCG Linux guests on one host, private socketpair Ethernet'
    : 'Three local processes, native loopback P2P');
  const rows = run.events;
  const boots = {}, tips = new Map([[0,genesis]]), utxos = new Map();
  let index = 0;
  function take(id,event,height,pending,links) {
    const row = rows[index++];
    assert.ok(row,'Missing '+id+' '+event+' event');
    assert.deepEqual([row.id,row.event,row.pending],[id,event,pending]);
    block(row,height);
    if (!tips.has(height)) tips.set(height,row.tip);
    assert.equal(row.tip,tips.get(height));
    if (event==='ready') {
      assert.equal(row.core,320100);
      assert.match(row.node,/^v24\./);
      if (vm) {
        assert.match(row.boot,/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
        boots[id] = row.boot;
        assert.equal(row.ip,hosts[id]);
        assert.equal(row.offline,false);
      }
    }
    if (vm) assert.equal(row.boot,boots[id]);
    assert.equal(row.networkactive,links!=='');
    if (links!==undefined) {
      assert.equal(row.connections,links.length);
      if (vm) assert.deepEqual([...row.channels].sort(),[...links].map(k=>hosts[k]).sort());
    }
    if (event==='halt') assert.equal(row.daemonStopped,true);
    return row;
  }

  take('B','ready',0,0);
  take('A','ready',0,0);
  const {recipient} = take('C','ready',0,0);
  if (vm) assert.equal(new Set(Object.values(boots)).size,3);
  assert.match(recipient,/^qbcrt1z[a-z0-9]{58}$/);
  take('A','fund',101,0);
  for (const id of 'ABC') take(id,'connected',101,0,id==='B'?'AC':'B');
  take('A','disconnect',101,0,'');
  take('B','one-peer',101,0,'C');
  const sent = take('A','pay '+recipient,101,1,'');
  assert.match(sent.txid,hex);
  assert.match(sent.signedDigest,hex);
  assert.equal(sent.offlineRetryRefused,true);
  assert.equal(sent.vsize,1455);
  assert.equal(sent.feeSats,2*sent.vsize);
  function checkPayment(row,confirmed=false) {
    assert.equal(row.txid,sent.txid);
    if (!confirmed) assert.equal(row.signedDigest,sent.signedDigest);
    if (row.id==='B') return;
    assert.equal(row.wallet.locked,true);
    assert.equal(row.wallet.confirmations,Number(confirmed));
    if (row.id==='C') {
      assert.equal(row.wallet.pendingSats,confirmed?0:payment);
      assert.equal(row.wallet.spendableSats,confirmed?payment:0);
    } else assert.equal(row.wallet.pendingSats,confirmed?0:5_000_000_000-payment-sent.feeSats);
  }
  checkPayment(sent);
  take('B','observe',101,0,'C');
  take('C','observe',101,0,'B');
  take('A','reconnect',101,1,'B');
  take('B','connected',101,0,'AC');
  take('B','observe',101,0,'AC');
  take('C','observe',101,0,'B');
  const retry = take('A','announce',101,1,'B');
  assert.deepEqual([retry.previewOnly,retry.explicitRetry,retry.interface],[true,true,vm?'API':'CLI']);
  const c = take('C','pending',101,1,'B');
  const b = take('B','pending',101,1,'AC');
  const a = take('A','pending',101,1,'B');
  for (const row of [retry,a,b,c]) checkPayment(row);
  assert.ok(a.txSentBytes>0 && b.txSentBytes>0);
  assert.equal(a.txSentBytes,b.txReceivedBytes);
  assert.equal(b.txSentBytes,c.txReceivedBytes);

  function audit(ids,h) {
    const confirmed = h!==103;
    for (const id of ids) {
      const row = take(id,'audit '+h,h,confirmed?0:1,id==='B' ? (h===102?'A':'AC') : 'B');
      checkPayment(row,confirmed);
      assert.deepEqual([row.verified,row.oldInputOnChain,row.creditedOnChain],[true,!confirmed,confirmed]);
      assert.match(row.utxoHash,hex);
      if (!utxos.has(h)) utxos.set(h,row.utxoHash);
      assert.equal(row.utxoHash,utxos.get(h));
    }
  }
  take('C','disconnect',101,1,'');
  take('B','one-peer',101,1,'A');
  take('B','confirm',102,0,'A');
  audit('AB',102);
  checkPayment(take('C','compete',103,1,''));
  take('C','reconnect',103,1,'B');
  audit('ABC',103);
  take('B','confirm',104,0,'AC');
  audit('ABC',104);
  for (const id of 'CBA') take(id,'halt',104,0);
  assert.equal(rows.length,index);
  assert.equal(new Set(tips.values()).size,5);
  assert.equal(new Set(utxos.values()).size,3);
  return [sent.txid,recipient,tips.get(104),...Object.values(boots)];
}

export function verifyConflict(r) {
  assert.equal(r.result,'pass');
  assert.ok(Number.isFinite(Date.parse(r.completedUTC)));
  assert.match(r.node,/^v24\./);
  assert.equal(r.daemonSHA256,daemon);
  assert.deepEqual([r.network,r.processes,r.topology],['native loopback regtest',3,'A -> B <- C']);
  assert.match(r.input.txid,hex);
  assert.equal(r.input.vout,0);
  assert.deepEqual(r.witnessBytes,[3309,1952]);
  assert.equal(r.vsize,1412);
  assert.equal(r.feeSats,2*r.vsize);
  const amount = 5_000_000_000-r.feeSats;
  const {common,losing,winning} = r;
  for (const [row,h] of [[common,101],[losing,102],[winning,104]]) {
    block(row,h);
    assert.match(row.utxoHash,hex);
  }
  assert.equal(new Set([common.tip,losing.tip,winning.tip,winning.paymentBlock]).size,4);
  for (const value of [losing.txid,winning.txid,winning.paymentBlock]) assert.match(value,hex);
  assert.notEqual(losing.txid,winning.txid);
  assert.deepEqual([losing.confirmedBy,winning.confirmedBy],['C','B']);
  assert.ok(winning.txBytesReceivedByB>0);
  assert.equal(losing.originalCreditSats,amount);
  assert.deepEqual(r.joined,{winningSats:amount,losingSats:0,winningDepth:3,losingDepth:-3,
    poolSizes:[0,0,0],utxoHash:winning.utxoHash});
  assert.deepEqual(r.restarted,r.joined);
  assert.deepEqual([r.losingOutputAbsent,r.verifyChainLevel4,r.cleanShutdown],[true,true,true]);
  return [losing.txid,winning.txid,winning.tip];
}

export function verifyWalletRollback(r) {
  const offline = read('evidence/v0.8/stability.json').daemon_sha256;
  if (existsSync(file('bin/qbitd-lab'))) assert.equal(sha('bin/qbitd-lab'),offline);
  assert.equal(r.daemonSHA256,offline);
  assert.deepEqual([r.result,r.network,r.samePatchedBinary,r.independentUpstream,r.separateDataDirectories],
    ['pass','disconnected private regtest',true,false,true]);
  assert.deepEqual([r.amountSats,r.requestedFeeRateSatPerVb],[payment,2]);
  const expected = ['pending','confirmed','invalidated','reconsidered'].map((step,i)=>{
    const depth = i%2;
    return {step,height:101+depth,mempoolSize:1-depth,confirmations:depth,
      trustedSats:payment*depth,untrustedPendingSats:payment*(1-depth),
      confirmedOutputs:depth,receiptCount:1};
  });
  for (const [path,kind,witness,vsize,fee] of [[r.taproot,'P2TR',[64],154,310],
    [r.qbit,'ML-DSA-65',[3309,1952],1455,2910]]) {
    for (const value of [path.signedDigest,path.txid,path.block]) assert.match(value,hex);
    assert.deepEqual([path.kind,path.witnessBytes,path.vsize,path.feeSats],[kind,witness,vsize,fee]);
    assert.equal(Math.ceil(path.weight/4),vsize);
    assert.equal(path.excessOverRequestedRateSats,fee-2*vsize);
    assert.deepEqual(path.checkpoints,expected);
  }
  assert.notEqual(r.taproot.txid,r.qbit.txid);
  assert.notEqual(r.taproot.block,r.qbit.block);
  assert.deepEqual([r.matchedReceiverStates,r.sameSignedBytesWithinEachRun,r.verifyChainLevel4,r.cleanShutdown],
    [true,true,true,true]);
}

export function verifyArchive() {
  assert.match(daemon,hex);
  if (existsSync(file('bin/qbitd-p2p'))) assert.equal(sha('bin/qbitd-p2p'),daemon);
  verifyWalletRollback(report('wallet-rollback'));
  const unique = [];
  for (const suffix of ['a','b']) {
    unique.push(...verifyPartition(report('proc-'+suffix),false),
      ...verifyPartition(report('vm-'+suffix),true),...verifyConflict(report('conflict-'+suffix)));
  }
  assert.equal(new Set(unique).size,unique.length,'Unexpected reuse across independent runs');
}
if (import.meta.main) {
  verifyArchive();
  console.log('Verified two local and two VM partitions, two local conflicts and a wallet rollback comparison.');
}
