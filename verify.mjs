import { formatAmount } from './chain.mjs';
import { loadChain } from './store.mjs';

try {
  const path = process.argv[2];
  if (!path) throw new Error('用法为 node verify.mjs 账本文件.json');
  const chain = loadChain(path);
  chain.verify();
  console.log('验证通过。高度 %d，流通量 %s Q。', chain.height, formatAmount(chain.supply));
  console.log('最新区块哈希', chain.tip);
} catch (err) {
  console.error('验证失败。', err.message);
  process.exitCode = 1;
}
