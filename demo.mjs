import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createLab } from './server.mjs';

const lab = createLab();
const [a0, b0] = lab.state().nodes;
assert.deepEqual(a0.balances, ['50', '0', '0']);
assert.equal(b0.supply, '0');
console.log('A mined block 1 and Alice received 50 Q. B is still at genesis.');
const [a1, b1] = lab.act({
  node: 'A', action: 'send', from: 'Alice', to: 'Bob', amount: '10', miner: 'Carol',
}).nodes;
assert.deepEqual(a1.balances, ['40', '10', '50']);
assert.equal(b1.height, 0);
console.log('Alice signed a payment of 10 Q to Bob. Carol mined block 2 and earned 50 Q.');
console.log('The block containing the payment is %d bytes.', a1.blocks[0].bytes);
lab.act({ node: 'B', action: 'sync' });
const [a, b] = lab.act({ node: 'B', action: 'verify' }).nodes;
assert.equal(a.tip, b.tip);
assert.deepEqual(a.balances, b.balances);
console.log('B independently verified the chain. Block hashes and balances match on both nodes.');
console.log('Alice %s Q  ·  Bob %s Q  ·  Carol %s Q', ...b.balances);
console.log('Tip hash', b.tip);
if (process.argv[2]) {
  writeFileSync(process.argv[2], JSON.stringify(lab.snapshot('B')), { flag: 'wx' });
  console.log('Public ledger exported to', process.argv[2]);
}
