// Offline replay of the reviewed-payment evidence. The mesh uses the existing
// loopback P2P binary. It never exposes the disconnected review wallet.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {verifyPayment} from './check-payment-review.mjs';
import {verifyBoundaries} from './check-payment-boundaries.mjs';
import {verifyFreshMesh} from './verify-freshness.mjs';

const file=p=>new URL('../'+p,import.meta.url);
const digest=p=>createHash('sha256').update(readFileSync(file(p))).digest('hex');
const read=p=>JSON.parse(readFileSync(file('evidence/v0.11-dev.6/'+p+'.json')));
const old=p=>JSON.parse(readFileSync(file('evidence/'+p+'.json')));

export function verifyGuard(guard) {
  assert.equal(guard.network,'private regtest');
  assert.equal(guard.coreVersion,320100);
  assert.equal(guard.standardPolicy,true);
  assert.equal(guard.p2p,false);
  assert.equal(guard.networkReactivation,false);
  assert.deepEqual(guard.rejectedStartupOptions,['mainnet','missingNetworkFlag','activeNetwork',
    'missingListenFlag','missingDataDir','blankDataDir','nonstandardPolicy','activationOverride','versionBitsOverride']);
  assert.equal(guard.verifyChainLevel4,true);
  assert.deepEqual([guard.signatureBytes,guard.publicKeyBytes,guard.headerBytes],[3309,1952,80]);
  assert.deepEqual([guard.immatureAt99,guard.matureAt100],['rejected','accepted']);
  assert.deepEqual(guard.rejectedByMempoolAndBlock,['missingWitness','emptySignature','changedSignature',
    'truncatedSignature','wrongKey','changedAmount','extraWitnessItem','missingDomain','explicitDefault','unknownHashType']);
  assert.deepEqual(guard.rollback.map(x=>[x.disconnected,x.rollbackHeight,x.restoredHeight,x.originalTip]),
    [[2,100,102,true],[50,100,150,true]]);
  assert.equal(guard.heightAfterRestart,150);
  assert.equal(guard.difficultyAdjustment.height,2016);
}

export function verifyTrials(payment,boundaries,guard,daemon) {
  verifyPayment(payment,daemon);
  verifyBoundaries(boundaries,daemon);
  verifyGuard(guard);
  const ids=[payment.tipBefore,payment.tipAfter,payment.inputTxid,payment.conflictInputTxid,
    payment.conflictTxid,payment.txid,...boundaries.inputs,boundaries.txid];
  assert.equal(new Set(ids).size,ids.length);
  return ids;
}

export function verifyArchive() {
  const build=read('build');
  assert.equal(build.profile,'qbitd-review');
  assert.equal(build.upstream,'bitcoin-32.1.tar.gz');
  assert.equal(build.upstreamSha256,'a5f2f61e32cf7f790641c9ec306a3c88ca7b5a556946956b1f35ffd7e27813f9');
  const artifacts={'bin/qbitd-review':build.binarySha256,'bin/qbitd-lab':old('v0.8/stability').daemon_sha256,
    'bin/qbitd-p2p':old('v0.9/guard').daemonSHA256,'upstream/bitcoin-32.1.tar.gz':build.upstreamSha256};
  assert.equal(new Set(Object.values(artifacts)).size,4);
  for(const [path,expected] of Object.entries(artifacts)) {
    if(existsSync(file(path))) assert.equal(digest(path),expected);
  }
  const paths=['core/build.sh','core/build-review.sh','core/qbit-core-32.1.patch','core/qbit-wallet-32.1.patch',
    'core/qbit-review-32.1.patch','core/qbit_wallet.cpp','core/wallet-cli.mjs','wallet/payment-review.mjs',
    'lab/check-payment-review.mjs','lab/check-payment-boundaries.mjs','core/test-core.mjs'];
  assert.deepEqual(build.source_sha256,Object.fromEntries(paths.map(p=>[p,digest(p)])));
  const ids=verifyTrials(read('payment'),read('boundaries'),read('guard'),build.binarySha256);
  for(const mode of ['proc','vm']) ids.push(...verifyFreshMesh(read(mode),mode==='vm'));
  assert.equal(new Set(ids).size,ids.length);
}

if(import.meta.main) {
  verifyArchive();
  console.log('Verified offline payment approval, input and change checks, startup guards and separate P2P trials.');
}
