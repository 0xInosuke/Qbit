import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createLab } from './server.mjs';

const lab = createLab();
const [a0, b0] = lab.state().nodes;
assert.deepEqual(a0.balances, ['50', '0', '0']);
assert.equal(b0.supply, '0');
console.log('A 挖出第 1 块，Alice 获得 50 Q。B 还在创世块。');
const [a1, b1] = lab.act({
  node: 'A', action: 'send', from: 'Alice', to: 'Bob', amount: '10', miner: 'Carol',
}).nodes;
assert.deepEqual(a1.balances, ['40', '10', '50']);
assert.equal(b1.height, 0);
console.log('Alice 签名转出 10 Q 给 Bob，Carol 挖出第 2 块，获得 50 Q。');
console.log('含转账的区块大小为 %d 字节。', a1.blocks[0].bytes);
lab.act({ node: 'B', action: 'sync' });
const [a, b] = lab.act({ node: 'B', action: 'verify' }).nodes;
assert.equal(a.tip, b.tip);
assert.deepEqual(a.balances, b.balances);
console.log('B 独立验证通过，两个节点的区块哈希与余额一致。');
console.log('Alice %s Q  ·  Bob %s Q  ·  Carol %s Q', ...b.balances);
console.log('最新区块哈希', b.tip);
if (process.argv[2]) {
  writeFileSync(process.argv[2], JSON.stringify(lab.snapshot('B')), { flag: 'wx' });
  console.log('已导出公开账本', process.argv[2]);
}
