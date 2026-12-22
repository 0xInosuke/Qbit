// Check the consistency of the archived test records without booting a VM.
// Does not authenticate their origin or independently reproduce a test result.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL('../' + name, import.meta.url));
const files = ['chain.mjs', 'difficulty.mjs', 'link.mjs', 'mempool.mjs',
  'peer.mjs', 'store.mjs', 'sync.mjs', 'wallet.mjs', 'lab/guest.mjs'];
const hashes = Object.fromEntries(files.map(name => [name, createHash('sha256').update(read(name)).digest('hex')]));

function equalLedger(a, b) {
  for (const prop of ['height','work','tip','balances']) assert.deepEqual(a[prop], b[prop], prop);
}
function check(mode) {
  const data = JSON.parse(read('evidence/v0.6/' + mode + '.json'));
  assert.equal(data.result, 'pass');
  assert.equal(data.relay, mode === 'relay');
  assert.equal(data.retarget_with_synthetic_timestamps, mode === 'retarget');
  assert.deepEqual(data.source_sha256, hashes, 'Local file hashes differ from those recorded during testing');
  const stages = data.events;
  const select = (id, event, i = 0) => {
    const item = stages.filter(s => s.id === id && s.event === event)[i];
    assert.ok(item, id + ' ' + event);
    return item;
  };
  const a = select('A', 'ready'), b = select('B', 'ready'), boot = select('B','ready',1);
  assert.equal(new Set([a.boot, b.boot, boot.boot]).size, 3);
  assert.equal(b.empty, true);
  assert.equal(a.height, 2);
  const joined = select('B', data.relay ? 'receive' : 'join');
  equalLedger(a, joined);
  assert.deepEqual(joined.sync, { mode:'delta', receivedBlocks:2 });
  equalLedger(boot, select('B','halt'));
  const end = select('A','compare');
  assert.match(end.tip, /^[0-9a-f]{64}$/);
  for (const id of ['A','B']) {
    const other = select(id,'compare');
    assert.equal(other.remoteTip, end.tip);
    assert.equal(other.boot, id === 'A' ? a.boot : boot.boot);
    equalLedger(end, other);
    equalLedger(end, select(id, 'halt', id === 'A' ? 0 : 1));
  }
  if (data.relay) {
    assert.equal(a.suppliedPayment, true);
    assert.equal(b.suppliedPayment, false);
    assert.equal(boot.suppliedPayment, false);
    const restored = select('B','restore');
    assert.equal(restored.offline, true);
    const signed = select('A','offer').pendingSHA256;
    assert.equal(signed.length, 1);
    assert.match(signed[0], /^[0-9a-f]{64}$/);
    for (const e of [joined,boot,restored]) {
      equalLedger(a, e);
      assert.deepEqual(e.pendingSHA256, signed);
    }
    for (const e of [select('B','settle'),select('A','confirm')]) {
      equalLedger(end, e);
      assert.deepEqual(e.minedSHA256, signed);
      assert.equal(e.pending, 0);
      assert.deepEqual(e.pendingSHA256, []);
    }
    assert.deepEqual(select('A','confirm').sync, { mode:'delta', receivedBlocks:1 });
    assert.equal(end.height, 3);
    assert.deepEqual(end.balances, ['43','57','50']);
  } else {
    assert.ok(select('B','partition').failure);
    assert.notEqual(select('A','fork').tip, select('B','fork').tip);
    const rejoin = select('B','rejoin');
    equalLedger(end, rejoin);
    const adjusted = mode === 'retarget';
    equalLedger(boot, select('B', adjusted ? 'grow' : 'fork'));
    equalLedger(end, select('A', adjusted ? 'grow' : 'extend'));
    assert.equal(rejoin.pending, 0);
    assert.equal(rejoin.sync.mode, 'delta');
    assert.ok(rejoin.sync.receivedBlocks >= end.height - 2 && rejoin.sync.receivedBlocks <= end.height);
    assert.deepEqual([boot.height, boot.work], adjusted ? [12,'45056'] : [3,'12288']);
    assert.deepEqual([end.height, end.work], adjusted ? [11,'49152'] : [4,'16384']);
    assert.deepEqual(end.balances, adjusted ? ['43','507','0'] : ['43','157','0']);
  }
  console.log(mode, 'records match. Final height', end.height, 'balances', end.balances.join(' / '), 'Q');
}
// Use a fixed allowlist rather than reading arbitrary paths in a report.
const meshFiles = [...files.slice(0,-1), 'lab/mesh-guest.mjs', 'lab/guest-init.sh',
  'lab/accept.py','lab/mesh.py','lab/archive.py','lab/create-mesh.mjs','lab/fixtures.mjs'];
function checkMesh() {
  const data = JSON.parse(read('evidence/v0.6/mesh.json'));
  assert.equal(data.result,'pass');
  const expected = Object.fromEntries(meshFiles.map(name =>
    [name,createHash('sha256').update(read(name)).digest('hex')]));
  assert.deepEqual(data.source_sha256,expected);
  assert.match(data.paymentSHA256,/^[0-9a-f]{64}$/);
  const stages = data.events;
  const order = 'A.ready B.ready C.ready A.serve B.join C.join C.halt A.offer B.receive B.settle A.confirm C.ready C.rejoin A.compare B.compare C.compare C.halt B.halt A.halt';
  assert.deepEqual(stages.map(e => e.id + '.' + e.event), order.split(' '));
  const [a,b,c,serve,bJoin,cJoin,halt,offer,received,mined,confirmed,restored,rejoined] = stages;
  const ips = { A:'10.17.17.1', B:'10.17.17.2', C:'10.17.17.3' };
  assert.equal(new Set([a.boot,b.boot,c.boot,restored.boot]).size,4);
  for (const [i,e] of stages.entries()) {
    assert.equal(e.boot, e.id === 'A' ? a.boot : e.id === 'B' ? b.boot : i < 11 ? c.boot : restored.boot);
    if (e.event === 'ready') {
      assert.equal(e.ip,ips[e.id]);
      assert.deepEqual(e.peers,Object.values(ips).filter(ip=> ip !== e.ip));
      assert.equal(e.suppliedPayment,e.id === 'A');
      assert.equal(e.suppliedLedger,e.id === 'A');
      assert.equal(e.offline, e === restored);
    }
  }
  assert.ok(b.empty && c.empty);
  assert.deepEqual([a.height,a.work,a.balances],[2,'8192',['50','50','0']]);
  for (const e of [serve,bJoin,cJoin,halt,offer,received,restored]) equalLedger(a,e);
  for (const e of [offer,received]) assert.deepEqual(e.pendingSHA256,[data.paymentSHA256]);
  assert.equal(received.sync.relayAdded,1);
  function sources(stage, expected) {
    const rows = stage.sync.sources;
    assert.equal(rows.length,Object.keys(expected).length);
    let count = 0, blocks = 0;
    for (const [i,[name,n]] of Object.entries(expected).entries()) {
      const row = rows[i];
      assert.equal(row.endpoint,ips[name]+':4718');
      assert.equal(row.ok,n !== null);
      if (n === null) continue;
      count++;
      blocks += n;
      assert.equal(row.mode,'delta');
      assert.equal(row.receivedBlocks,n);
      for (const k of ['height','work','tip']) assert.equal(row[k],stage[k]);
    }
    assert.equal(stage.sync.validSources,count);
    assert.equal(stage.sync.failedSources,rows.length-count);
    assert.equal(stage.sync.receivedBlocks,blocks);
  }
  sources(bJoin,{A:2});
  sources(cJoin,{A:2,B:2});
  sources(received,{C:null,A:0});
  sources(confirmed,{C:null,B:1});
  sources(rejoined,{A:1,B:1});
  assert.match(mined.tip,/^[0-9a-f]{64}$/);
  assert.deepEqual([mined.height,mined.work,mined.balances],[3,'12288',['43','57','50']]);
  for (const e of [mined,confirmed,rejoined,...stages.slice(13)]) {
    equalLedger(mined,e);
    assert.equal(e.pending,0);
    assert.deepEqual(e.minedSHA256,[data.paymentSHA256]);
    if (e.event === 'compare') {
      const expectedTips = Object.fromEntries(Object.entries(ips).filter(([id])=>id !== e.id)
        .map(([,ip])=>[ip,mined.tip]));
      assert.deepEqual(e.remoteTips,expectedTips);
    }
  }
  console.log('mesh records match across all three nodes. Final height',mined.height,'balances',mined.balances.join(' / '),'Q');
}
checkMesh();
for (const mode of ['relay', 'basic', 'retarget']) check(mode);
const log = read('evidence/v0.6/regression.txt').toString('utf8');
const count = log.match(/^✔ /gm)?.length;
assert.ok(count > 0);
for (const [key, expected] of Object.entries({tests:count, pass:count, fail:0, skipped:0, cancelled:0, todo:0})) {
  assert.ok(log.split('\n').includes('ℹ ' + key + ' ' + expected));
}
console.log('Checked', new Set([...files,...meshFiles]).size, 'source files, 4 VM runs and', count, 'archived test results.');
