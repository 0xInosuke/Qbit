// Isolated test-wallet process. The only inputs are local files, public
// transaction parameters and a single passphrase line on standard input.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createBackup, restoreBackup } from './backup.mjs';
import { createWallet, validAddress, verifyBytes } from './wallet.mjs';
import { parseAmount, formatAmount, signingBytes, txid } from './chain.mjs';
import { loadChain, readJsonFile } from './store.mjs';

const usage = `QBIT · Offline test wallet (test coins have no monetary value)
node offline.mjs create --wallet <encrypted-backup>
node offline.mjs address --wallet <encrypted-backup>
node offline.mjs sign --wallet <encrypted-backup> --ledger <ledger> --to <address> --amount <Q> --out <transaction-file>
Pipe a single line containing a 12–256 character test passphrase to standard input. Neither create nor sign overwrites an existing file.`;

async function passphrase() {
  if (process.stdin.isTTY) throw new Error('To avoid echoing the passphrase, pipe it in as described in the README');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 514) throw new Error('Passphrase input too long');
  }
  const value = text.replace(/\r?\n$/, '');
  if (!value || /[\r\n\0]/.test(value)) throw new Error('Provide a test passphrase on a single line');
  return value;
}

function writeNew(path, data) {
  writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600, flush: true });
}

async function run() {
  const [, , command, ...args] = process.argv;
  if (command === '--help') return console.log(usage);
  if (!['create', 'address', 'sign'].includes(command)) throw new Error(usage);
  const names = command === 'sign' ? ['wallet', 'ledger', 'to', 'amount', 'out'] : ['wallet'];
  const { values } = parseArgs({
    args, options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
  });
  if (names.some(name => !values[name]) || args.length !== 2 * names.length) throw new Error(usage);
  if (command === 'create') {
    const wallet = createWallet();
    const secret = await passphrase();
    const backup = createBackup(wallet, secret);
    if (restoreBackup(backup, secret).address !== wallet.address) throw new Error('Backup verification failed');
    writeNew(values.wallet, backup);
    return console.log(JSON.stringify({ address: wallet.address }));
  }
  const backup = readJsonFile(values.wallet, 16 * 1024);
  const wallet = restoreBackup(backup, await passphrase());
  if (command === 'address') return console.log(JSON.stringify({ address: wallet.address }));

  if (!validAddress(values.to)) throw new Error('Invalid recipient address');
  const amount = parseAmount(values.amount);
  const chain = loadChain(values.ledger);
  const tx = chain.payment(wallet, values.to, amount);
  if (!verifyBytes(tx.publicKey, signingBytes(tx), tx.signature)) throw new Error('Local signature verification failed');
  writeNew(values.out, tx);
  console.log(JSON.stringify({
    txid: txid(tx), from: wallet.address, to: values.to,
    amount: formatAmount(amount), ledgerTip: chain.tip,
  }));
}

if (import.meta.main) {
  run().catch(err => {
    // Never echo file contents, passphrases, or unrecognized command arguments.
    const reason = err.code === 'EEXIST' ? 'Refusing to overwrite an existing output file' :
      err.code === 'ENOENT' ? 'File or directory not found' :
      err instanceof SyntaxError || err.code?.startsWith('ERR_PARSE_ARGS') ? 'Invalid file format or arguments' :
      err.message;
    console.error('Offline operation failed.', reason);
    process.exitCode = 1;
  });
}
