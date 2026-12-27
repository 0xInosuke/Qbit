// Replay the two disconnected explorer trials without launching a browser or daemon.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const file = name => new URL('../' + name, import.meta.url);
const read = name => JSON.parse(readFileSync(file('evidence/' + name + '.json')));
const daemon = read('v0.8/stability').daemon_sha256;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const amount = 700_000_000;
const methods = [
  'getblock', 'getblockchaininfo', 'getblockhash', 'getmempoolinfo', 'getnetworkinfo',
  'getpeerinfo', 'getrawmempool', 'getrawtransaction', 'help',
];

function expectedTrial(report, browser) {
  const { completedUTC, node, txid, signedDigest, events } = report;
  assert.match(completedUTC, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(new Date(completedUTC).toISOString(), completedUTC);
  assert.match(node, /^v24\.(?:[89]|[1-9]\d+)\.\d+$/);
  assert.ok(Array.isArray(events) && events.length === 4);

  const checkpoints = [101, 102, 103, 104].map((height, index) => {
    const { tip } = events[index];
    const confirmed = height === 102 || height === 104;
    const blockHash = confirmed ? tip : null;
    const common = { height, tip, confirmations: Number(confirmed) };
    if (browser) return { ...common, blockHash };
    return {
      ...common, txBlock: blockHash, txCount: 1, orphanAbsent: height >= 103 ? true : null,
      balanceSats: confirmed ? amount : 0, pendingSats: confirmed ? 0 : amount,
    };
  });
  return {
    result: 'pass', completedUTC, node, binarySha256: daemon, txid, signedDigest,
    events: checkpoints, staleMarked: true, level4: true, cleanShutdown: true,
  };
}

export function verifyReceipts(browser, http) {
  const { chromium, pauseHeldMs } = browser;
  assert.match(chromium, /^[1-9]\d*(?:\.\d+){3}$/);
  assert.ok(Number.isSafeInteger(pauseHeldMs) && pauseHeldMs > 3000);
  assert.ok(isDeepStrictEqual(browser, {
    ...expectedTrial(browser, true), network: 'one disconnected regtest daemon',
    chromium, documents: 1, scriptErrors: 0, blocked: 0,
    viewports: [{ width: 1280, height: 820 }, { width: 360, height: 790 }],
    vout: 0, amountSats: amount, pauseHeldMs, addressCredits: 1, duplicateIndexRejected: true,
  }), 'Invalid browser receipt report');
  assert.ok(isDeepStrictEqual(http, {
    ...expectedTrial(http, false), network: 'one disconnected regtest daemon per fixture',
    methods, unchangedPoolAndTip: true, automatic: { initialHeight: 101, minedAt: 102, seconds: 3 },
  }), 'Invalid HTTP explorer report');

  const ids = [browser, http].flatMap(run => [run.txid, run.signedDigest, ...run.events.map(row => row.tip)]);
  for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
  const reserved = [daemon, genesis, '0'.repeat(64)];
  assert.equal(new Set([...reserved, ...ids]).size, reserved.length + ids.length,
    'Expected independent payment and branch identities');
  return ids;
}

export function verifyArchive() {
  const binary = file('bin/qbitd-lab');
  if (existsSync(binary)) assert.equal(createHash('sha256').update(readFileSync(binary)).digest('hex'), daemon);
  return verifyReceipts(read('v0.11-dev.14/browser'), read('v0.11-dev.14/http'));
}

if (import.meta.main) {
  verifyArchive();
  console.log('Verified independent browser and HTTP observations of one credit through rollback and reconfirmation.');
}
