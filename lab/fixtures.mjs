// Only signed payments, public addresses and the initial ledger leave the
// fixture builder. In relay mode B receives no payment from the builder.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chain, UNIT } from '../chain.mjs';
import { createWallet } from '../wallet.mjs';
const dir = process.argv[2];
const [payer, alice, bob] = Array.from({ length: 3 }, createWallet);
const chain = new Chain();
chain.mine(payer.address);
chain.mine(alice.address);
function write(path, value) {
  writeFileSync(join(dir, path), JSON.stringify(value), { flag: 'wx', mode: 0o600 });
}
write('seed.json', chain.snapshot());
write('addresses.json', [payer.address, alice.address, bob.address]);
write('A.qtx', chain.payment(payer, alice.address, 7 * UNIT));
if (process.argv[3] !== '--relay') {
  write('B.qtx', chain.payment(payer, bob.address, 11 * UNIT));
}
