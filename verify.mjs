import { formatAmount } from './chain.mjs';
import { loadChain } from './store.mjs';

try {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node verify.mjs ledger.json');
  const chain = loadChain(path);
  chain.verify();
  console.log('Verified at height %d with a circulating supply of %s Q.', chain.height, formatAmount(chain.supply));
  console.log('Tip hash', chain.tip);
} catch (err) {
  console.error('Verification failed.', err.message);
  process.exitCode = 1;
}
